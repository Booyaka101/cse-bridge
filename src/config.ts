/**
 * Runtime configuration, read once from the environment.
 *
 * Every knob has a working default so `npx cse-bridge` next to a local SearXNG
 * needs no configuration at all.
 */

import { trimTrailingSlashes } from './http.ts';
import { DEFAULT_PAGEMAP_MAX, DEFAULT_PAGEMAP_TIMEOUT_MS, DEFAULT_PAGEMAP_TTL_MS } from './pagemap.ts';
import { SERPER_BASE_URL } from './serper.ts';

export type SearchBackend = 'searxng' | 'brave' | 'serper';
export type SearchFallback = 'none' | 'brave' | 'serper';

export interface Config {
  /** Primary base URL of the SearXNG instance to proxy, no trailing slash. */
  searxngUrl: string;
  /** Ordered pool of SearXNG base URLs for failover (contains at least one URL). */
  searxngUrls: string[];
  /** Optional Brave Search API subscription token (`X-Subscription-Token`). */
  braveApiKey: string | undefined;
  /** Optional Serper.dev API key (`X-API-KEY`). */
  serperApiKey: string | undefined;
  /** Serper.dev API base URL (default https://google.serper.dev, overridable for testing/proxies). */
  serperBaseUrl: string;
  /** Primary search backend: self-hosted SearXNG (default), Brave Search API, or Serper.dev. */
  searchBackend: SearchBackend;
  /** Optional fallback when all SearXNG instances fail or are degraded. */
  searchFallback: SearchFallback;
  /** TCP port the bridge listens on. */
  port: number;
  /** Interface the bridge binds to. */
  host: string;
  /**
   * Accepted values for the `key` query param. Empty set means the bridge does
   * not check `key` at all (Google's `key` is required by clients, so it is
   * always accepted when this is empty).
   */
  keys: Set<string>;
  /** Path to profiles.yml. May be absent; a built-in default profile is used. */
  profilesFile: string;
  /** Per-request timeout against SearXNG, milliseconds. */
  timeoutMs: number;
  /**
   * How long a query's result set stays stable so paging through it does not
   * re-shuffle. 0 disables caching (and with it, disjoint deep pages).
   */
  cacheTtlMs: number;
  /** Maximum number of distinct queries held in the result-set cache. */
  cacheMax: number;
  /**
   * Reconstruct `item.pagemap` by fetching result pages. Off by default; a
   * profile's `pagemap:` key overrides this per `cx`.
   */
  pagemap: boolean;
  /** Result pages fetched per request when pagemap is on. */
  pagemapMax: number;
  /** Per-URL deadline for a pagemap fetch, milliseconds. */
  pagemapTimeoutMs: number;
  /** Deadline for the whole enrichment pass, milliseconds. */
  pagemapBudgetMs: number;
  /** Lifetime of a cached page, milliseconds. 0 disables the pagemap cache. */
  pagemapTtlMs: number;
  /** Let pagemap fetch loopback/private-network hosts. */
  pagemapAllowPrivate: boolean;
}

const DEFAULTS = {
  searxngUrl: 'http://localhost:8888',
  serperBaseUrl: SERPER_BASE_URL,
  searchBackend: 'searxng' as SearchBackend,
  searchFallback: 'none' as SearchFallback,
  port: 8080,
  host: '0.0.0.0',
  profilesFile: 'profiles.yml',
  timeoutMs: 20_000,
  cacheTtlMs: 300_000,
  cacheMax: 256,
  pagemap: false,
  pagemapMax: DEFAULT_PAGEMAP_MAX,
  pagemapTimeoutMs: DEFAULT_PAGEMAP_TIMEOUT_MS,
  pagemapTtlMs: DEFAULT_PAGEMAP_TTL_MS,
  pagemapAllowPrivate: false,
} as const;

/**
 * Waves of `PAGEMAP_CONCURRENCY` fetches needed to cover the default
 * `pagemapMax`. The budget therefore scales with the per-URL timeout instead of
 * silently capping it at some fixed number of seconds.
 */
const PAGEMAP_BUDGET_WAVES = 3;

export class ConfigError extends Error {}

function parsePort(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new ConfigError(`${name} must be an integer between 0 and 65535, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** An absolute http(s) URL as origin plus path, with no trailing slash. Throws ConfigError. */
export function parseUrl(raw: string | undefined, name: string, fallback: string): string {
  const value = raw === undefined || raw === '' ? fallback : raw;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an absolute http(s) URL, got ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${name} must use http:// or https://, got ${JSON.stringify(value)}`);
  }
  return parsed.origin + trimTrailingSlashes(parsed.pathname);
}

const TRUE_WORDS = ['on', 'true', 'yes', '1'];
const FALSE_WORDS = ['off', 'false', 'no', '0'];

function parseToggle(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (TRUE_WORDS.includes(value)) return true;
  if (FALSE_WORDS.includes(value)) return false;
  throw new ConfigError(`${name} must be on or off (true/false and 1/0 also work), got ${JSON.stringify(raw)}`);
}

function parseEnum<T extends string>(raw: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (raw === undefined || raw === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (allowed.includes(value as T)) return value as T;
  throw new ConfigError(`${name} must be one of ${allowed.join(', ')}, got ${JSON.stringify(raw)}`);
}

function parseUrlList(raw: string, name: string): string[] {
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new ConfigError(`${name} must contain at least one http(s) URL, got ${JSON.stringify(raw)}`);
  }
  return [...new Set(entries.map((entry) => parseUrl(entry, name, '')))];
}

/** Parse a process environment into a validated Config. Throws ConfigError. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keys = new Set(
    (env['CSE_BRIDGE_KEYS'] ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k.length > 0),
  );

  const rawUrls = env['SEARXNG_URLS'];
  const searxngUrls =
    rawUrls !== undefined && rawUrls !== ''
      ? parseUrlList(rawUrls, 'SEARXNG_URLS')
      : [parseUrl(env['SEARXNG_URL'], 'SEARXNG_URL', DEFAULTS.searxngUrl)];
  const searxngUrl = searxngUrls[0]!;

  const rawBraveKey = env['BRAVE_API_KEY']?.trim();
  const braveApiKey = rawBraveKey !== undefined && rawBraveKey.length > 0 ? rawBraveKey : undefined;
  const rawSerperKey = env['SERPER_API_KEY']?.trim();
  const serperApiKey = rawSerperKey !== undefined && rawSerperKey.length > 0 ? rawSerperKey : undefined;
  const serperBaseUrl = parseUrl(env['SERPER_BASE_URL'], 'SERPER_BASE_URL', DEFAULTS.serperBaseUrl);
  const searchBackend = parseEnum(
    env['SEARCH_BACKEND'],
    'SEARCH_BACKEND',
    ['searxng', 'brave', 'serper'] as const,
    DEFAULTS.searchBackend,
  );
  const searchFallback = parseEnum(
    env['SEARCH_FALLBACK'],
    'SEARCH_FALLBACK',
    ['none', 'brave', 'serper'] as const,
    DEFAULTS.searchFallback,
  );

  if (searchBackend === 'brave' && braveApiKey === undefined) {
    throw new ConfigError('SEARCH_BACKEND=brave requires BRAVE_API_KEY to be set.');
  }
  if (searchFallback === 'brave' && braveApiKey === undefined) {
    throw new ConfigError('SEARCH_FALLBACK=brave requires BRAVE_API_KEY to be set.');
  }
  if (searchBackend === 'serper' && serperApiKey === undefined) {
    throw new ConfigError('SEARCH_BACKEND=serper requires SERPER_API_KEY to be set.');
  }
  if (searchFallback === 'serper' && serperApiKey === undefined) {
    throw new ConfigError('SEARCH_FALLBACK=serper requires SERPER_API_KEY to be set.');
  }

  // The enrichment budget defaults to a multiple of the per-URL timeout, so it
  // has to be resolved before the object literal.
  const pagemapTimeoutMs = parsePositiveInt(
    env['CSE_BRIDGE_PAGEMAP_TIMEOUT_MS'],
    'CSE_BRIDGE_PAGEMAP_TIMEOUT_MS',
    DEFAULTS.pagemapTimeoutMs,
  );

  return {
    searxngUrl,
    searxngUrls,
    braveApiKey,
    serperApiKey,
    serperBaseUrl,
    searchBackend,
    searchFallback,
    port: parsePort(env['PORT'], 'PORT', DEFAULTS.port),
    host: env['HOST'] && env['HOST'] !== '' ? env['HOST'] : DEFAULTS.host,
    keys,
    profilesFile: env['PROFILES_FILE'] && env['PROFILES_FILE'] !== '' ? env['PROFILES_FILE'] : DEFAULTS.profilesFile,
    timeoutMs: parsePositiveInt(env['CSE_BRIDGE_TIMEOUT_MS'], 'CSE_BRIDGE_TIMEOUT_MS', DEFAULTS.timeoutMs),
    cacheTtlMs: parseNonNegativeInt(env['CSE_BRIDGE_CACHE_TTL_MS'], 'CSE_BRIDGE_CACHE_TTL_MS', DEFAULTS.cacheTtlMs),
    cacheMax: parsePositiveInt(env['CSE_BRIDGE_CACHE_MAX'], 'CSE_BRIDGE_CACHE_MAX', DEFAULTS.cacheMax),
    pagemap: parseToggle(env['CSE_BRIDGE_PAGEMAP'], 'CSE_BRIDGE_PAGEMAP', DEFAULTS.pagemap),
    pagemapMax: parseNonNegativeInt(env['CSE_BRIDGE_PAGEMAP_MAX'], 'CSE_BRIDGE_PAGEMAP_MAX', DEFAULTS.pagemapMax),
    pagemapTimeoutMs,
    pagemapBudgetMs: parsePositiveInt(
      env['CSE_BRIDGE_PAGEMAP_BUDGET_MS'],
      'CSE_BRIDGE_PAGEMAP_BUDGET_MS',
      pagemapTimeoutMs * PAGEMAP_BUDGET_WAVES,
    ),
    pagemapTtlMs: parseNonNegativeInt(env['CSE_BRIDGE_PAGEMAP_TTL_MS'], 'CSE_BRIDGE_PAGEMAP_TTL_MS', DEFAULTS.pagemapTtlMs),
    pagemapAllowPrivate: parseToggle(
      env['CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE'],
      'CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE',
      DEFAULTS.pagemapAllowPrivate,
    ),
  };
}
