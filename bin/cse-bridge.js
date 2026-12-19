#!/usr/bin/env node
/**
 * cse-bridge CLI.
 *
 * Reads configuration from the environment (see --help), starts the HTTP
 * bridge, and shuts down cleanly on SIGINT/SIGTERM.
 */

import { createRequire } from 'node:module';
import process from 'node:process';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const HELP = `cse-bridge ${pkg.version}

  A self-hosted stand-in for Google's Custom Search JSON API (retired
  2027-01-01), served from your own SearXNG instance.

USAGE
  cse-bridge                      start the bridge
  cse-bridge import <annotations.xml> [context.xml] --cx NAME [--write]
                                  turn a Programmable Search Engine's
                                  downloaded site list into a profile. Prints
                                  YAML, or appends it to PROFILES_FILE
  cse-bridge scan [path...] [--json] [--bridge-url URL]
                                  list the places your code calls Google's
                                  Custom Search JSON API and the change each
                                  one needs. Exits 1 if any still does
  cse-bridge --help               show this message
  cse-bridge --version            print the version

ENDPOINTS
  GET /customsearch/v1            Google customsearch#search wire format
  GET /customsearch/v1/siterestrict
                                  the same, for the retired Site Restricted API
  GET /healthz                    liveness + backend reachability

ENVIRONMENT
  SEARXNG_URL             Base URL of your SearXNG instance
                          (default http://localhost:8888). Its settings.yml
                          must list 'json' under search.formats.
  SEARXNG_URLS            Comma-separated list of SearXNG URLs for failover.
                          Takes precedence over SEARXNG_URL when set.
  BRAVE_API_KEY           Optional Brave Search API key (X-Subscription-Token)
                          for SEARCH_BACKEND=brave or SEARCH_FALLBACK=brave.
  SERPER_API_KEY          Optional Serper.dev API key (X-API-KEY) for
                          SEARCH_BACKEND=serper or SEARCH_FALLBACK=serper.
  SERPER_BASE_URL         Optional Serper.dev base URL
                          (default https://google.serper.dev).
  SEARCH_BACKEND          Primary backend: 'searxng' (default), 'brave',
                          or 'serper'.
  SEARCH_FALLBACK         Fallback when SearXNG fails or is degraded:
                          'none' (default), 'brave', or 'serper'.
  PORT                    Listen port (default 8080)
  HOST                    Bind address (default 0.0.0.0)
  CSE_BRIDGE_KEYS         Comma-separated list of accepted 'key' values.
                          Unset or empty disables key checking entirely.
  PROFILES_FILE           Path to profiles.yml mapping cx -> backend profile
                          (default ./profiles.yml; missing file is fine)
  CSE_BRIDGE_TIMEOUT_MS   Per-request backend timeout (default 20000)
  CSE_BRIDGE_CACHE_TTL_MS How long a query's result set stays stable so deep
                          pages stay disjoint (default 300000; 0 disables)
  CSE_BRIDGE_CACHE_MAX    Distinct queries held in that cache (default 256)
  CSE_BRIDGE_PAGEMAP      'on' rebuilds item.pagemap by fetching result pages
                          (default off). A profile's pagemap: key wins over it.
  CSE_BRIDGE_PAGEMAP_MAX  Result URLs fetched per request (default 10)
  CSE_BRIDGE_PAGEMAP_TIMEOUT_MS
                          Per-URL deadline (default 3000)
  CSE_BRIDGE_PAGEMAP_BUDGET_MS
                          Deadline for the whole enrichment pass
                          (default 3x the per-URL timeout)
  CSE_BRIDGE_PAGEMAP_TTL_MS
                          Lifetime of a cached page (default 3600000)
  CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE
                          'on' lets pagemap fetch loopback/private addresses,
                          needed only for an intranet index (default off)

EXAMPLE
  SEARXNG_URL=http://localhost:8888 cse-bridge
  curl 'http://localhost:8080/customsearch/v1?key=k&cx=default&q=rust+async&num=3'
`;

async function loadDist(name) {
  try {
    return await import(`../dist/${name}.js`);
  } catch (err) {
    process.stderr.write(
      `cse-bridge: build output is missing (dist/${name}.js).\n` +
        `If you are running from a git checkout, run 'npm install && npm run build' first.\n` +
        `Underlying error: ${err && err.message ? err.message : err}\n`,
    );
    process.exitCode = 1;
    return undefined;
  }
}

const SUBCOMMANDS = { import: 'runImport', scan: 'runScan' };

async function main() {
  const argv = process.argv.slice(2);
  if (Object.hasOwn(SUBCOMMANDS, argv[0]) && !argv.includes('--help') && !argv.includes('-h')) {
    const mod = await loadDist(argv[0]);
    if (!mod) return;
    process.exitCode = mod[SUBCOMMANDS[argv[0]]](argv.slice(1), {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      env: process.env,
      cwd: process.cwd(),
    });
    return;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  const unknown = argv.filter((a) => a.startsWith('-'));
  if (unknown.length > 0) {
    process.stderr.write(`cse-bridge: unknown option ${unknown[0]}\nRun 'cse-bridge --help'.\n`);
    process.exitCode = 2;
    return;
  }
  if (argv.length > 0) {
    process.stderr.write(`cse-bridge: unknown command ${argv[0]}\nRun 'cse-bridge --help'.\n`);
    process.exitCode = 2;
    return;
  }

  const mod = await loadDist('server');
  if (!mod) return;

  let bridge;
  try {
    bridge = mod.bridgeFromEnv(process.env);
  } catch (err) {
    process.stderr.write(`cse-bridge: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
    return;
  }

  let address;
  try {
    address = await bridge.listen();
  } catch (err) {
    const code = err && err.code;
    if (code === 'EADDRINUSE') {
      process.stderr.write(
        `cse-bridge: port ${bridge.config.port} is already in use. Set PORT to a free port.\n`,
      );
    } else if (code === 'EACCES') {
      process.stderr.write(
        `cse-bridge: not permitted to bind ${bridge.config.host}:${bridge.config.port}.\n`,
      );
    } else {
      process.stderr.write(`cse-bridge: could not start: ${err && err.message ? err.message : err}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const shown = address.host === '0.0.0.0' || address.host === '::' ? 'localhost' : address.host;
  const backendLine =
    bridge.config.searchBackend === 'brave'
      ? 'brave (https://api.search.brave.com)'
      : bridge.config.searchBackend === 'serper'
        ? `serper (${bridge.config.serperBaseUrl})`
        : bridge.config.searxngUrls.join(', ') +
          (bridge.config.searchFallback !== 'none' ? ` (fallback: ${bridge.config.searchFallback})` : '');
  process.stdout.write(
    `cse-bridge ${pkg.version}\n` +
      `  listening   http://${shown}:${address.port}\n` +
      `  endpoint    http://${shown}:${address.port}/customsearch/v1\n` +
      `  backend     ${backendLine}\n` +
      `  profiles    ${bridge.profiles.names().join(', ')}` +
      `${bridge.profiles.source ? ` (from ${bridge.profiles.source})` : ' (built-in default)'}\n` +
      `  auth        ${bridge.config.keys.size > 0 ? `${bridge.config.keys.size} key(s) required` : 'disabled (any key accepted)'}\n` +
      `  pagemap     ${bridge.config.pagemap ? `on (up to ${bridge.config.pagemapMax} result pages fetched per request)` : 'off'}\n`,
  );

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    process.stdout.write(`\ncse-bridge: ${signal} received, shutting down.\n`);
    bridge.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
    // Do not let a hung connection block shutdown forever.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`cse-bridge: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
