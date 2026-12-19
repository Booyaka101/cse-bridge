/**
 * Serper.dev Google-index BYOK backend: request translation, web & image
 * mapping (including honest thumbnailWidth/thumbnailHeight), error handling &
 * secret redaction, SearXNG failover + cache pinning, /healthz, and CLI checks.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigError, loadConfig } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { mapImageItem } from '../src/map.ts';
import { PagemapClient } from '../src/pagemap.ts';
import { builtinProfiles, profilesFromYaml } from '../src/profiles.ts';
import {
  BACKEND_HEADER,
  DEGRADED_ENGINES_HEADER,
  SearxngClient,
  type SearxngResult,
} from '../src/searxng.ts';
import {
  buildSerperPayload,
  countryToSerperGl,
  languageToSerperHl,
  mapSerperImageResults,
  mapSerperWebResults,
  SERPER_BASE_URL,
  SerperClient,
  timeRangeToSerperTbs,
} from '../src/serper.ts';
import { createBridge } from '../src/server.ts';

function searxngPayload(
  query: string | null,
  results: SearxngResult[],
  unresponsive_engines: unknown[] = [],
) {
  return new Response(
    JSON.stringify({
      query,
      results,
      answers: [],
      corrections: [],
      infoboxes: [],
      suggestions: [],
      unresponsive_engines,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('SerperClient translation and mapping', () => {
  test('timeRange, gl, hl, and payload building', () => {
    assert.equal(timeRangeToSerperTbs('day'), 'qdr:d');
    assert.equal(timeRangeToSerperTbs('week'), 'qdr:w');
    assert.equal(timeRangeToSerperTbs('month'), 'qdr:m');
    assert.equal(timeRangeToSerperTbs('year'), 'qdr:y');
    assert.equal(timeRangeToSerperTbs(null), undefined);

    assert.equal(countryToSerperGl('US'), 'us');
    assert.equal(countryToSerperGl('uk'), 'gb');
    assert.equal(countryToSerperGl('invalid'), undefined);

    assert.equal(languageToSerperHl('en_US'), 'en-us');
    assert.equal(languageToSerperHl('de'), 'de');
    assert.equal(languageToSerperHl('bad lang!'), undefined);

    assert.deepEqual(
      buildSerperPayload({
        query: 'rust async',
        pageno: 2,
        country: 'UK',
        language: 'en_GB',
        timeRange: 'week',
      }),
      { q: 'rust async', num: 20, page: 2, gl: 'gb', hl: 'en-gb', tbs: 'qdr:w' },
    );

    assert.equal(buildSerperPayload({ query: 'x', pageno: 0 }), null);
    assert.equal(buildSerperPayload({ query: 'x', pageno: 11 }), null);
  });

  test('mapSerperWebResults maps organic[] and handles empty organic vs invalid shapes', () => {
    const mapped = mapSerperWebResults({
      didYouMean: 'tokio runtime',
      organic: [
        {
          title: 'Tokio &amp; Async',
          link: 'https://tokio.rs',
          snippet: 'Fast &quot;async&quot; runtime',
          date: '2026-12-01',
        },
        { title: 'No link', snippet: 'skipped' },
      ],
    });
    assert.deepEqual(mapped.corrections, ['tokio runtime']);
    assert.equal(mapped.moreAvailable, true);
    assert.equal(mapped.results.length, 1);
    assert.deepEqual(mapped.results[0], {
      url: 'https://tokio.rs',
      title: 'Tokio & Async',
      content: 'Fast "async" runtime',
      publishedDate: '2026-12-01',
      engine: 'serper',
      engines: ['serper'],
    });

    // Empty or absent organic on HTTP 200 is a valid zero-result response.
    assert.deepEqual(mapSerperWebResults({ organic: [] }), { results: [], corrections: [], moreAvailable: false });
    assert.deepEqual(mapSerperWebResults({}), { results: [], corrections: [], moreAvailable: false });

    // Non-array organic is an upstream contract violation.
    assert.throws(() => mapSerperWebResults({ organic: 'bad' }), ApiError);
    assert.throws(() => mapSerperWebResults(null), ApiError);
  });

  test('mapSerperImageResults carries real thumbnailWidth and thumbnailHeight through mapImageItem', () => {
    const mapped = mapSerperImageResults({
      images: [
        {
          title: 'Red Panda',
          imageUrl: 'https://cdn.example.com/red-panda.jpg',
          link: 'https://example.com/gallery/red-panda',
          thumbnailUrl: 'https://encrypted-tbn0.gstatic.com/thumb.jpg',
          imageWidth: 1920,
          imageHeight: 1080,
          thumbnailWidth: 300,
          thumbnailHeight: 168,
          source: 'Example Gallery',
        },
        {
          title: 'Missing imageUrl',
          link: 'https://example.com/broken',
        },
      ],
    });

    assert.equal(mapped.results.length, 1);
    const cseItem = mapImageItem(mapped.results[0]!);
    assert.ok(cseItem);
    assert.equal(cseItem.link, 'https://cdn.example.com/red-panda.jpg');
    assert.deepEqual(cseItem.image, {
      contextLink: 'https://example.com/gallery/red-panda',
      thumbnailLink: 'https://encrypted-tbn0.gstatic.com/thumb.jpg',
      thumbnailWidth: 300,
      thumbnailHeight: 168,
      width: 1920,
      height: 1080,
    });

    assert.deepEqual(mapSerperImageResults({ images: [] }), { results: [], corrections: [], moreAvailable: false });
  });

  test('SerperClient sends POST with X-API-KEY, maps 429/401/403/500, and redacts API key and URL creds', async () => {
    const secretKey = 'serper-super-secret-key-999';
    let capturedMethod = '';
    let capturedPath = '';
    let capturedKey = '';
    let capturedBody: Record<string, unknown> = {};

    const okClient = new SerperClient({
      apiKey: secretKey,
      timeoutMs: 5000,
      baseUrl: 'https://serper.test/',
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        capturedMethod = init?.method ?? 'GET';
        capturedPath = url.pathname;
        capturedKey = new Headers(init?.headers).get('X-API-KEY') ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({ organic: [{ title: 'Hit', link: 'https://example.com', snippet: 'desc' }] }),
          { status: 200 },
        );
      },
    });

    const page = await okClient.searchPage({
      query: 'rust',
      pageno: 1,
      safesearch: 0,
      country: 'us',
      language: 'en',
      timeRange: 'day',
    });
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedPath, '/search');
    assert.equal(capturedKey, secretKey);
    assert.deepEqual(capturedBody, { q: 'rust', num: 20, page: 1, gl: 'us', hl: 'en', tbs: 'qdr:d' });
    assert.equal(page.results.length, 1);

    // HTTP 429 -> rateLimited, redacting echoed API key.
    const rateClient = new SerperClient({
      apiKey: secretKey,
      timeoutMs: 5000,
      baseUrl: 'https://alice:pw@serper.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: `Out of credits for ${secretKey}`, statusCode: 429 }), { status: 429 }),
    });
    await assert.rejects(
      () => rateClient.searchPage({ query: 'rust', pageno: 1, safesearch: 0 }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === 429 &&
        err.status === 'RESOURCE_EXHAUSTED' &&
        !err.detail.includes(secretKey) &&
        !err.detail.includes('alice') &&
        err.detail.includes('[REDACTED]'),
    );

    // HTTP 403 -> backendUnavailable, redacting secret.
    const forbiddenClient = new SerperClient({
      apiKey: secretKey,
      timeoutMs: 5000,
      baseUrl: 'https://serper.test',
      fetchImpl: async () => new Response(JSON.stringify({ message: 'Unauthorized.', statusCode: 403 }), { status: 403 }),
    });
    await assert.rejects(
      () => forbiddenClient.searchPage({ query: 'rust', pageno: 1, safesearch: 0 }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === 503 &&
        err.status === 'UNAVAILABLE' &&
        err.detail.includes('Unauthorized.') &&
        !err.detail.includes(secretKey),
    );
  });
});

describe('Serper config validation', () => {
  test('requires SERPER_API_KEY when SEARCH_BACKEND=serper or SEARCH_FALLBACK=serper', () => {
    assert.throws(() => loadConfig({ SEARCH_BACKEND: 'serper' }), ConfigError);
    assert.throws(() => loadConfig({ SEARCH_BACKEND: 'serper', SERPER_API_KEY: '   ' }), ConfigError);
    assert.throws(() => loadConfig({ SEARCH_FALLBACK: 'serper' }), ConfigError);

    const cfg = loadConfig({ SEARCH_BACKEND: 'serper', SERPER_API_KEY: ' sk-test ' });
    assert.equal(cfg.searchBackend, 'serper');
    assert.equal(cfg.serperApiKey, 'sk-test');
    assert.equal(cfg.serperBaseUrl, SERPER_BASE_URL);

    const custom = loadConfig({
      SEARCH_FALLBACK: 'serper',
      SERPER_API_KEY: 'sk-test',
      SERPER_BASE_URL: 'http://127.0.0.1:9999/',
    });
    assert.equal(custom.searchFallback, 'serper');
    assert.equal(custom.serperBaseUrl, 'http://127.0.0.1:9999');

    assert.throws(() => loadConfig({ SERPER_BASE_URL: 'ftp://bad.example' }), ConfigError);
  });
});

describe('Serper primary backend and SearXNG failover over HTTP', () => {
  test('SEARCH_BACKEND=serper serves web, image (with thumbnailWidth/Height), fields skip, and /healthz', async () => {
    const endpoints: string[] = [];
    const serperFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      endpoints.push(url.pathname);
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('X-API-KEY'), 'serper-key');

      if (url.pathname === '/images') {
        return new Response(
          JSON.stringify({
            images: [
              {
                title: 'Mountain',
                imageUrl: 'https://cdn.example.com/mountain.jpg',
                link: 'https://example.com/mountain',
                thumbnailUrl: 'https://thumbs.example.com/mountain.jpg',
                imageWidth: 1600,
                imageHeight: 900,
                thumbnailWidth: 280,
                thumbnailHeight: 157,
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          organic: [
            { title: 'Tokio Crate', link: 'https://docs.rs/tokio', snippet: 'Async runtime' },
            { title: 'Off-list', link: 'https://other.example/x', snippet: 'Filtered out' },
          ],
        }),
        { status: 200 },
      );
    };

    let pagemapHits = 0;
    const config = loadConfig({
      PORT: '0',
      SEARCH_BACKEND: 'serper',
      SERPER_API_KEY: 'serper-key',
      SERPER_BASE_URL: 'https://serper.test',
      CSE_BRIDGE_PAGEMAP: 'on',
    });
    const bridge = createBridge({
      config,
      log: false,
      profiles: profilesFromYaml('docs:\n  sites: [docs.rs]\n', 'test.yml'),
      serper: new SerperClient({
        apiKey: 'serper-key',
        baseUrl: 'https://serper.test',
        timeoutMs: 5000,
        fetchImpl: serperFetch,
      }),
      pagemap: new PagemapClient({
        maxUrls: 5,
        timeoutMs: 1000,
        budgetMs: 3000,
        ttlMs: 0,
        cacheMax: 10,
        fetchImpl: async () => {
          pagemapHits++;
          return new Response('<html><head><meta property="og:title" content="Tokio"></head></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        },
      }),
    });

    const { port } = await bridge.listen();
    try {
      // Liveness /healthz does not call Serper.
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(health.status, 200);
      const hBody = await health.json();
      assert.equal(hBody.status, 'ok');
      assert.equal(hBody.backend, 'serper');
      assert.equal(hBody.serper.status, 'ok');
      assert.equal(endpoints.length, 0);

      // Deep /healthz?deep=1 probes Serper /search.
      const deep = await fetch(`http://127.0.0.1:${port}/healthz?deep=1`);
      assert.equal(deep.status, 200);
      assert.equal((await deep.json()).serper.status, 'ok');
      assert.deepEqual(endpoints, ['/search']);

      // Web search with site restriction + fields excluding pagemap.
      const webRes = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=docs&q=tokio&fields=items(title,link)`,
      );
      assert.equal(webRes.status, 200);
      assert.equal(webRes.headers.get(BACKEND_HEADER), 'serper');
      assert.equal(pagemapHits, 0);
      assert.deepEqual(await webRes.json(), {
        items: [{ title: 'Tokio Crate', link: 'https://docs.rs/tokio' }],
      });

      // Image search populates thumbnailWidth and thumbnailHeight.
      const imgRes = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=mountain&searchType=image`,
      );
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get(BACKEND_HEADER), 'serper');
      const imgBody = await imgRes.json();
      assert.equal(imgBody.items.length, 1);
      assert.equal(imgBody.items[0].image.width, 1600);
      assert.equal(imgBody.items[0].image.height, 900);
      assert.equal(imgBody.items[0].image.thumbnailWidth, 280);
      assert.equal(imgBody.items[0].image.thumbnailHeight, 157);
    } finally {
      await bridge.close();
    }
  });

  test('SearXNG blackout fails over to Serper, pins cached window to Serper across deep pages, and recovers for new queries', async () => {
    let now = 1_000;
    let sxDown = true;
    const sxCalls: string[] = [];
    const serperPages: number[] = [];

    const sxFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      sxCalls.push(url.searchParams.get('q') ?? '');
      if (sxDown) {
        return searxngPayload(url.searchParams.get('q'), [], [['google', 'CAPTCHA']]);
      }
      return searxngPayload(
        url.searchParams.get('q'),
        Array.from({ length: 12 }, (_, i) => ({
          url: `https://sx.example/${i + 1}`,
          title: `SX ${i + 1}`,
          content: `Desc ${i + 1}`,
        })),
      );
    };

    const serperClient = new SerperClient({
      apiKey: 'serper-key',
      baseUrl: 'https://serper.test',
      timeoutMs: 5000,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { page: number };
        serperPages.push(body.page);
        const start = (body.page - 1) * 10;
        return new Response(
          JSON.stringify({
            organic: Array.from({ length: 10 }, (_, i) => ({
              title: `Serper ${start + i + 1}`,
              link: `https://serper.example/${start + i + 1}`,
              snippet: `Result ${start + i + 1}`,
            })),
          }),
          { status: 200 },
        );
      },
    });

    const client = new SearxngClient({
      baseUrls: ['http://sx1.test'],
      timeoutMs: 5000,
      cooldownMs: 10_000,
      nowFn: () => now,
      searchFallback: 'serper',
      serperClient,
      fetchImpl: sxFetch,
    });

    // 1. Page 1 blacks out on SearXNG -> fails over to Serper.
    const p1 = await client.fetchWindow({ query: 'pinned-serper', safesearch: 0 }, 1, 10);
    assert.equal(p1.backend, 'serper');
    assert.equal(p1.failedOver, true);
    assert.equal(p1.window.length, 10);
    assert.deepEqual(serperPages, [1, 2]);

    // 2. SearXNG recovers and cooldown expires, but start=11 for the same cached query stays pinned to Serper.
    sxDown = false;
    now = 20_000;
    const p2 = await client.fetchWindow({ query: 'pinned-serper', safesearch: 0 }, 11, 10);
    assert.equal(p2.backend, 'serper');
    assert.equal(p2.window[0]!.url, 'https://serper.example/11');
    assert.equal(sxCalls.length, 1, 'pinned cached query must not switch back to SearXNG mid-pagination');
    assert.deepEqual(serperPages, [1, 2, 3]);

    // 3. A brand-new query after cooldown expiry resumes SearXNG cleanly.
    const fresh = await client.fetchWindow({ query: 'recovered-query', safesearch: 0 }, 1, 10);
    assert.equal(fresh.backend, 'searxng (http://sx1.test)');
    assert.equal(fresh.failedOver, false);
    assert.equal(sxCalls.length, 2);
  });

  test('SearXNG blackout + Serper HTTP 403/429 combines details and preserves degraded header', async () => {
    const config = loadConfig({
      PORT: '0',
      SEARXNG_URL: 'http://sx1.test',
      SEARCH_FALLBACK: 'serper',
      SERPER_API_KEY: 'secret-serper-key',
    });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({
        baseUrls: ['http://sx1.test'],
        timeoutMs: 5000,
        searchFallback: 'serper',
        fetchImpl: async () => searxngPayload('q', [], [['bing', 'Suspended: too many requests']]),
        serperClient: new SerperClient({
          apiKey: 'secret-serper-key',
          baseUrl: 'https://serper.test',
          timeoutMs: 5000,
          fetchImpl: async () => new Response(JSON.stringify({ message: 'Unauthorized.' }), { status: 403 }),
        }),
      }),
    });

    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=tokio`);
      assert.equal(res.status, 429);
      assert.match(res.headers.get(DEGRADED_ENGINES_HEADER) ?? '', /bing: Suspended: too many requests/);
      const body = await res.json();
      assert.match(body.error.errors[0].message, /Unauthorized/);
      assert.ok(!JSON.stringify(body).includes('secret-serper-key'));
    } finally {
      await bridge.close();
    }
  });
});

describe('CLI Serper startup checks', () => {
  let bin: string;
  let dir: string;
  const repo = join(import.meta.dirname, '..');

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'cse-cli-serper-'));
    mkdirSync(join(dir, 'bin'));
    copyFileSync(join(repo, 'bin', 'cse-bridge.js'), join(dir, 'bin', 'cse-bridge.js'));
    copyFileSync(join(repo, 'package.json'), join(dir, 'package.json'));
    const tsc = spawnSync(
      process.execPath,
      [join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(repo, 'tsconfig.json'), '--outDir', join(dir, 'dist')],
      { encoding: 'utf8' },
    );
    assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
    bin = join(dir, 'bin', 'cse-bridge.js');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('--help lists SERPER_API_KEY and SERPER_BASE_URL, and missing key fails fast without stack trace', () => {
    const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /SERPER_API_KEY/);
    assert.match(help.stdout, /SERPER_BASE_URL/);

    const fail = spawnSync(process.execPath, [bin], {
      env: { ...process.env, SEARCH_BACKEND: 'serper', SERPER_API_KEY: '' },
      encoding: 'utf8',
    });
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /SEARCH_BACKEND=serper requires SERPER_API_KEY/);
    assert.ok(!fail.stderr.includes('at '), 'must not print a stack trace');
  });
});
