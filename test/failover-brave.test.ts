/**
 * Multi-URL SearXNG failover, cooldown tracking, `unresponsive_engines`
 * blackout detection vs genuine empty results, Brave Search REST client,
 * and `orTerms`/`hq` query building end-to-end.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BraveClient,
  buildBraveSearchUrl,
  countryToBrave,
  languageToBrave,
  mapBraveImageResults,
  mapBraveWebResults,
  safesearchToBrave,
  timeRangeToFreshness,
} from '../src/brave.ts';
import { loadConfig } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { PagemapClient } from '../src/pagemap.ts';
import { builtinProfiles, profilesFromYaml } from '../src/profiles.ts';
import {
  BACKEND_HEADER,
  DEGRADED_ENGINES_HEADER,
  SearxngClient,
  type SearxngResult,
} from '../src/searxng.ts';
import { createBridge, VERSION, type Bridge } from '../src/server.ts';

function searxngPayload(
  query: string | null,
  results: SearxngResult[],
  unresponsive_engines: unknown[] = [],
  corrections: unknown[] = [],
) {
  return new Response(
    JSON.stringify({
      query,
      results,
      answers: [],
      corrections,
      infoboxes: [],
      suggestions: [],
      unresponsive_engines,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function sampleResults(count: number, prefix = 'https://docs.rs/tokio'): SearxngResult[] {
  return Array.from({ length: count }, (_, i) => ({
    url: `${prefix}/${i + 1}`,
    title: `Tokio ${i + 1}`,
    content: `Async runtime ${i + 1}`,
    engine: 'duckduckgo',
  }));
}

describe('SearXNG multi-URL failover and unresponsive_engines detection', () => {
  test('worked example: Backend 1 blackout (empty + unresponsive_engines) fails over to Backend 2 with 200', async () => {
    const seenHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seenHosts.push(url.origin);
      if (url.origin === 'http://sx1.test') {
        return searxngPayload(url.searchParams.get('q'), [], [['brave', 'Suspended: too many requests']]);
      }
      return searxngPayload(url.searchParams.get('q'), sampleResults(15));
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URLS: 'http://sx1.test,http://sx2.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=tokio`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get(BACKEND_HEADER), 'searxng (http://sx2.test)');
      assert.equal(res.headers.get(DEGRADED_ENGINES_HEADER), 'brave: Suspended: too many requests');
      const body = await res.json();
      assert.equal(body.items.length, 10);
      assert.equal(body.items[0].link, 'https://docs.rs/tokio/1');
      assert.deepEqual(seenHosts, ['http://sx1.test', 'http://sx2.test']);
    } finally {
      await bridge.close();
    }
  });

  test('all backends blackout with suspended engines -> Google-envelope 429 naming the suspended engine', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === 'http://sx1.test') {
        return searxngPayload(url.searchParams.get('q'), [], [['brave', 'Suspended: too many requests']]);
      }
      return searxngPayload(url.searchParams.get('q'), [], [['duckduckgo', 'CAPTCHA']]);
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URLS: 'http://sx1.test,http://sx2.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=tokio`);
      assert.equal(res.status, 429);
      assert.match(res.headers.get(DEGRADED_ENGINES_HEADER) ?? '', /brave: Suspended: too many requests/);
      assert.match(res.headers.get(DEGRADED_ENGINES_HEADER) ?? '', /duckduckgo: CAPTCHA/);
      const body = await res.json();
      assert.equal(body.error.code, 429);
      assert.equal(body.error.status, 'RESOURCE_EXHAUSTED');
      assert.equal(body.error.errors[0].reason, 'rateLimitExceeded');
      assert.match(body.error.errors[0].message, /brave/);
      assert.match(body.error.errors[0].message, /Suspended: too many requests/);
      assert.match(body.error.errors[0].message, /duckduckgo/);
    } finally {
      await bridge.close();
    }
  });

  test('non-rate-limit unresponsive_engines blackout returns 503 naming the engine', async () => {
    const fetchImpl: typeof fetch = async () =>
      searxngPayload('q', [], [['bing', 'HTTP protocol error']]);

    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx1.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=tokio`);
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error.code, 503);
      assert.equal(body.error.status, 'UNAVAILABLE');
      assert.match(body.error.errors[0].message, /bing: HTTP protocol error/);
    } finally {
      await bridge.close();
    }
  });

  test('genuine 0-result query (empty unresponsive_engines) stays HTTP 200 without items', async () => {
    const fetchImpl: typeof fetch = async () => searxngPayload('zzzzznonexistent', [], []);
    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx1.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=zzzzznonexistent`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get(BACKEND_HEADER), null);
      assert.equal(res.headers.get(DEGRADED_ENGINES_HEADER), null);
      const body = await res.json();
      assert.equal(body.items, undefined);
      assert.equal(body.searchInformation.totalResults, '0');
    } finally {
      await bridge.close();
    }
  });

  test('partial unresponsive_engines with results > 0 succeeds without failing over', async () => {
    const seenHosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seenHosts.push(url.origin);
      return searxngPayload(
        url.searchParams.get('q'),
        sampleResults(12, 'https://example.com'),
        [['brave', 'too many requests'], ['duckduckgo', 'CAPTCHA']],
      );
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URLS: 'http://sx1.test,http://sx2.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=tokio`);
      assert.equal(res.status, 200);
      assert.deepEqual(seenHosts, ['http://sx1.test'], 'must not fail over when primary returned results');
      assert.equal(res.headers.get(BACKEND_HEADER), 'searxng (http://sx1.test)');
      assert.equal(res.headers.get(DEGRADED_ENGINES_HEADER), 'brave: too many requests; duckduckgo: CAPTCHA');
      const body = await res.json();
      assert.equal(body.items.length, 10);
    } finally {
      await bridge.close();
    }
  });

  test('deep pagination pageno >= 2 returning empty + unresponsive_engines is treated as end-of-results, not blackout', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const pageno = Number(url.searchParams.get('pageno') ?? '1');
      if (pageno === 1) {
        return searxngPayload('q', [
          { url: 'https://example.com/1', title: '1', content: 'c1' },
          { url: 'https://example.com/2', title: '2', content: 'c2' },
        ]);
      }
      return searxngPayload('q', [], [['brave', 'Suspended: too many requests']]);
    };

    const c = new SearxngClient({ baseUrl: 'http://sx1.test', timeoutMs: 5000, fetchImpl });
    const res = await c.fetchWindow({ query: 'q', safesearch: 0 }, 1, 10);
    assert.equal(res.window.length, 2);
    assert.equal(res.hasMore, false);
  });

  test('cooldown skips degraded Backend 1 until expiry, then probes and recovers', async () => {
    let now = 1_000;
    let sx1Fixed = false;
    const calls: string[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url.origin);
      if (url.origin === 'http://sx1.test') {
        if (!sx1Fixed) return new Response('down', { status: 503 });
        return searxngPayload(url.searchParams.get('q'), sampleResults(12, 'https://sx1.example'));
      }
      return searxngPayload(url.searchParams.get('q'), sampleResults(12, 'https://sx2.example'));
    };

    const c = new SearxngClient({
      baseUrls: ['http://sx1.test', 'http://sx2.test'],
      timeoutMs: 5000,
      cooldownMs: 10_000,
      nowFn: () => now,
      fetchImpl,
    });

    // Request 1: sx1 fails -> enters cooldown -> sx2 answers.
    const r1 = await c.fetchWindow({ query: 'q1', safesearch: 0 }, 1, 10);
    assert.equal(r1.backend, 'searxng (http://sx2.test)');
    assert.equal(r1.failedOver, true);
    assert.equal(c.isInCooldown('http://sx1.test'), true);
    assert.deepEqual(calls, ['http://sx1.test', 'http://sx2.test']);

    // Request 2 inside cooldown: sx1 is skipped completely.
    calls.length = 0;
    now = 5_000;
    const r2 = await c.fetchWindow({ query: 'q2', safesearch: 0 }, 1, 10);
    assert.equal(r2.backend, 'searxng (http://sx2.test)');
    assert.equal(r2.failedOver, true);
    assert.deepEqual(calls, ['http://sx2.test']);

    // Request 3 after cooldown expires: sx1 is probed and takes over again.
    calls.length = 0;
    sx1Fixed = true;
    now = 12_000;
    assert.equal(c.isInCooldown('http://sx1.test'), false);
    const r3 = await c.fetchWindow({ query: 'q3', safesearch: 0 }, 1, 10);
    assert.equal(r3.backend, 'searxng (http://sx1.test)');
    assert.equal(r3.failedOver, false);
    assert.deepEqual(calls, ['http://sx1.test']);
  });

  test('blackout failure does not poison cache and single-URL setup recovers on next request', async () => {
    let blocked = true;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (blocked) return searxngPayload(url.searchParams.get('q'), [], [['brave', 'Suspended: too many requests']]);
      return searxngPayload(url.searchParams.get('q'), sampleResults(12));
    };

    const c = new SearxngClient({ baseUrl: 'http://sx1.test', timeoutMs: 5000, cooldownMs: 30_000, fetchImpl });
    await assert.rejects(
      () => c.fetchWindow({ query: 'same', safesearch: 0 }, 1, 10),
      (err: unknown) => err instanceof ApiError && err.code === 429,
    );

    blocked = false;
    const ok = await c.fetchWindow({ query: 'same', safesearch: 0 }, 1, 10);
    assert.equal(ok.window.length, 10);
  });

  test('searchPage() itself fails over across baseUrls', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      seen.push(url.origin);
      if (url.origin === 'http://sx1.test') {
        return searxngPayload(url.searchParams.get('q'), [], [['brave', 'Suspended: too many requests']]);
      }
      return searxngPayload(url.searchParams.get('q'), [{ url: 'https://sx2.example/1', title: 'OK' }]);
    };

    const c = new SearxngClient({
      baseUrls: ['http://sx1.test', 'http://sx2.test'],
      timeoutMs: 5000,
      fetchImpl,
    });
    const res = await c.searchPage({ query: 'test', pageno: 1, safesearch: 0 });
    assert.equal(res.results.length, 1);
    assert.deepEqual(seen, ['http://sx1.test', 'http://sx2.test']);
  });

  test('/healthz reports ok when at least one SearXNG URL in the pool answers', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === 'http://sx1.test') throw Object.assign(new Error('ECONNREFUSED'), { name: 'TypeError' });
      return new Response('<html>searxng</html>', { status: 200 });
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URLS: 'http://sx1.test,http://sx2.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.searxng.status, 'ok');
      assert.deepEqual(body.searxng.urls, ['http://sx1.test', 'http://sx2.test']);
    } finally {
      await bridge.close();
    }
  });
});

describe('BraveClient translation and mapping', () => {
  test('safesearch, freshness, country and language translations', () => {
    assert.equal(safesearchToBrave(0), 'off');
    assert.equal(safesearchToBrave(1), 'moderate');
    assert.equal(safesearchToBrave(2), 'strict');
    assert.equal(safesearchToBrave(1, 'image'), 'strict');
    assert.equal(safesearchToBrave(0, 'image'), 'off');

    assert.equal(timeRangeToFreshness('day'), 'pd');
    assert.equal(timeRangeToFreshness('week'), 'pw');
    assert.equal(timeRangeToFreshness('month'), 'pm');
    assert.equal(timeRangeToFreshness('year'), 'py');
    assert.equal(timeRangeToFreshness(null), undefined);

    assert.equal(countryToBrave('us'), 'US');
    assert.equal(countryToBrave('uk'), 'GB');
    assert.equal(countryToBrave('zz'), undefined);

    assert.equal(languageToBrave('de'), 'de');
    assert.equal(languageToBrave('zh-CN'), 'zh-hans');
    assert.equal(languageToBrave('iw'), 'he');
    assert.equal(languageToBrave('en-US'), 'en');
    assert.equal(languageToBrave('xx'), undefined);
  });

  test('buildBraveSearchUrl builds web and image URLs with documented params', () => {
    const webUrl = new URL(
      buildBraveSearchUrl('https://api.search.brave.com', {
        query: 'rust async',
        pageno: 2,
        country: 'de',
        language: 'de',
        safesearch: 1,
        timeRange: 'week',
      })!,
    );
    assert.equal(webUrl.pathname, '/res/v1/web/search');
    assert.equal(webUrl.searchParams.get('q'), 'rust async');
    assert.equal(webUrl.searchParams.get('count'), '20');
    assert.equal(webUrl.searchParams.get('offset'), '1');
    assert.equal(webUrl.searchParams.get('country'), 'DE');
    assert.equal(webUrl.searchParams.get('search_lang'), 'de');
    assert.equal(webUrl.searchParams.get('safesearch'), 'moderate');
    assert.equal(webUrl.searchParams.get('freshness'), 'pw');
    assert.equal(webUrl.searchParams.get('text_decorations'), 'false');

    assert.equal(
      buildBraveSearchUrl('https://api.search.brave.com', { query: 'q', pageno: 11, safesearch: 0 }),
      null,
      'web offset > 9 is outside Brave limit',
    );

    const imgUrl = new URL(
      buildBraveSearchUrl('https://api.search.brave.com', {
        query: 'red panda',
        pageno: 1,
        searchType: 'image',
        country: 'jp',
        language: 'ja',
        safesearch: 1,
        timeRange: 'day',
      })!,
    );
    assert.equal(imgUrl.pathname, '/res/v1/images/search');
    assert.equal(imgUrl.searchParams.get('safesearch'), 'strict', 'image search does not allow moderate');
    assert.equal(imgUrl.searchParams.get('freshness'), null, 'image search has no freshness');
    assert.equal(imgUrl.searchParams.get('offset'), null, 'image search has no offset');
    assert.equal(imgUrl.searchParams.get('country'), 'JP');
    assert.equal(imgUrl.searchParams.get('search_lang'), 'ja');
    assert.equal(
      buildBraveSearchUrl('https://api.search.brave.com', { query: 'red panda', pageno: 2, searchType: 'image', safesearch: 0 }),
      null,
    );
  });

  test('mapBraveWebResults and mapBraveImageResults convert to SearxngResult[] cleanly', () => {
    const web = mapBraveWebResults({
      type: 'search',
      query: { original: 'tkoio', altered: 'tokio', more_results_available: true },
      web: {
        results: [
          {
            title: 'Tokio',
            url: 'https://tokio.rs/',
            description: 'Asynchronous Rust runtime',
            page_age: '2026-08-01T00:00:00Z',
          },
          {
            title: 'Fallback snippet',
            url: 'https://docs.rs/tokio',
            extra_snippets: ['Extra excerpt'],
          },
        ],
      },
    });
    assert.deepEqual(web.corrections, ['tokio']);
    assert.equal(web.moreAvailable, true);
    assert.deepEqual(web.results, [
      {
        url: 'https://tokio.rs/',
        title: 'Tokio',
        content: 'Asynchronous Rust runtime',
        publishedDate: '2026-08-01T00:00:00Z',
        engine: 'brave',
        engines: ['brave'],
      },
      {
        url: 'https://docs.rs/tokio',
        title: 'Fallback snippet',
        content: 'Extra excerpt',
        engine: 'brave',
        engines: ['brave'],
      },
    ]);

    const emptyWeb = mapBraveWebResults({ type: 'search', query: { original: 'zzz', more_results_available: false } });
    assert.deepEqual(emptyWeb, { results: [], corrections: [], moreAvailable: false });

    const img = mapBraveImageResults({
      type: 'images',
      query: { original: 'red panda' },
      results: [
        {
          type: 'image_result',
          title: 'Red panda photo',
          url: 'https://example.com/gallery/rp',
          thumbnail: { src: 'https://imgs.search.brave.com/thumb.jpg', width: 500, height: 333 },
          properties: { url: 'https://cdn.example.com/rp.jpg', width: 1920, height: 1080 },
          page_fetched: '2026-10-01T12:00:00Z',
        },
        {
          type: 'image_result',
          title: 'Missing image url',
          url: 'https://example.com/page-only',
        },
      ],
    });
    assert.equal(img.moreAvailable, false);
    assert.equal(img.results.length, 2);
    assert.deepEqual(img.results[0], {
      url: 'https://example.com/gallery/rp',
      title: 'Red panda photo',
      img_src: 'https://cdn.example.com/rp.jpg',
      thumbnail_src: 'https://imgs.search.brave.com/thumb.jpg',
      resolution: '1920 x 1080',
      publishedDate: '2026-10-01T12:00:00Z',
      category: 'images',
      engine: 'brave',
      engines: ['brave'],
    });
    assert.equal(img.results[1]?.img_src, undefined);
  });

  test('BraveClient sends X-Subscription-Token and maps HTTP 429 / 401 / 400 errors', async () => {
    let seenToken: string | null = null;
    const okClient = new BraveClient({
      apiKey: 'secret-token',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async (_input, init) => {
        seenToken = new Headers(init?.headers).get('X-Subscription-Token');
        return new Response(JSON.stringify({ type: 'search', web: { results: [] } }), { status: 200 });
      },
    });
    await okClient.searchPage({ query: 'hello', pageno: 1, safesearch: 0 });
    assert.equal(seenToken, 'secret-token');

    const rateClient = new BraveClient({
      apiKey: 'secret-token',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: 'ErrorResponse', error: { code: 'RATE_LIMITED', detail: 'Too many requests' } }), {
          status: 429,
        }),
    });
    await assert.rejects(
      () => rateClient.searchPage({ query: 'hello', pageno: 1, safesearch: 0 }),
      (err: unknown) => err instanceof ApiError && err.code === 429 && err.status === 'RESOURCE_EXHAUSTED',
    );

    const badKeyClient = new BraveClient({
      apiKey: 'secret-token',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: 'ErrorResponse', error: { code: 'SUBSCRIPTION_TOKEN_INVALID', detail: 'Invalid token' } }), {
          status: 422,
        }),
    });
    await assert.rejects(
      () => badKeyClient.searchPage({ query: 'hello', pageno: 1, safesearch: 0 }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === 503 &&
        err.detail.includes('SUBSCRIPTION_TOKEN_INVALID') &&
        !err.detail.includes('secret-token'),
    );

    const planClient = new BraveClient({
      apiKey: 'secret-token',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: 'ErrorResponse', error: { code: 'OPTION_NOT_IN_PLAN', detail: 'Image search not in plan' } }), {
          status: 400,
        }),
    });
    await assert.rejects(
      () => planClient.searchPage({ query: 'hello', pageno: 1, safesearch: 0, searchType: 'image' }),
      (err: unknown) => err instanceof ApiError && err.code === 503 && err.detail.includes('OPTION_NOT_IN_PLAN'),
    );
  });
});

describe('Brave fallback and primary backend over HTTP', () => {
  test('SearXNG blackout falls back to Brave BYOK with diagnostic headers and valid CSE items', async () => {
    const braveSeen: URL[] = [];
    const searxngFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return searxngPayload(url.searchParams.get('q'), [], [['brave', 'Suspended: too many requests']]);
    };
    const braveFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      braveSeen.push(url);
      assert.equal(new Headers(init?.headers).get('X-Subscription-Token'), 'brave-key');
      return new Response(
        JSON.stringify({
          type: 'search',
          query: { original: url.searchParams.get('q'), more_results_available: false },
          web: {
            results: Array.from({ length: 15 }, (_, i) => ({
              title: `Brave result ${i + 1}`,
              url: `https://brave-result.example/${i + 1}`,
              description: `Snippet ${i + 1}`,
            })),
          },
        }),
        { status: 200 },
      );
    };

    const config = loadConfig({
      PORT: '0',
      SEARXNG_URL: 'http://sx1.test',
      SEARCH_FALLBACK: 'brave',
      BRAVE_API_KEY: 'brave-key',
    });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({
        baseUrls: config.searxngUrls,
        timeoutMs: config.timeoutMs,
        searchFallback: config.searchFallback,
        fetchImpl: searxngFetch,
      }),
      brave: new BraveClient({
        apiKey: config.braveApiKey!,
        timeoutMs: config.timeoutMs,
        baseUrl: 'https://brave.test',
        fetchImpl: braveFetch,
      }),
    });
    const { port } = await bridge.listen();
    try {
      const res1 = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust&hq=async&orTerms=tokio%20smol&gl=de&dateRestrict=w1&safe=active`,
      );
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get(BACKEND_HEADER), 'brave');
      assert.equal(res1.headers.get(DEGRADED_ENGINES_HEADER), 'brave: Suspended: too many requests');
      const body1 = await res1.json();
      assert.equal(body1.items.length, 10);
      assert.equal(body1.items[0].link, 'https://brave-result.example/1');
      assert.equal(body1.queries.nextPage[0].startIndex, 11);

      assert.equal(braveSeen.length, 1);
      assert.equal(braveSeen[0]!.searchParams.get('q'), 'rust async (tokio OR smol)');
      assert.equal(braveSeen[0]!.searchParams.get('country'), 'DE');
      assert.equal(braveSeen[0]!.searchParams.get('freshness'), 'pw');
      assert.equal(braveSeen[0]!.searchParams.get('safesearch'), 'strict');

      // Page 2 is served from the stable cached Brave result set without hitting Brave again.
      const res2 = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust&hq=async&orTerms=tokio%20smol&gl=de&dateRestrict=w1&safe=active&start=11`,
      );
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get(BACKEND_HEADER), 'brave');
      const body2 = await res2.json();
      assert.equal(body2.items.length, 5);
      assert.equal(body2.items[0].link, 'https://brave-result.example/11');
      assert.equal(braveSeen.length, 1);
    } finally {
      await bridge.close();
    }
  });

  test('SEARCH_BACKEND=brave serves web, image, site-restricted profiles, pagemap, and /healthz', async () => {
    const braveFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/res/v1/images/search') {
        return new Response(
          JSON.stringify({
            type: 'images',
            query: { original: url.searchParams.get('q') },
            results: [
              {
                type: 'image_result',
                title: 'Red panda',
                url: 'https://gallery.example/panda',
                thumbnail: { src: 'https://imgs.brave.test/thumb.jpg' },
                properties: { url: 'https://cdn.example.com/panda.jpg', width: 1200, height: 800 },
              },
              {
                type: 'image_result',
                title: 'No image url',
                url: 'https://gallery.example/broken',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          type: 'search',
          query: { original: url.searchParams.get('q'), altered: 'corrected query', more_results_available: false },
          web: {
            results: [
              { title: 'On-list doc', url: 'https://docs.rs/tokio', description: 'Keep me' },
              { title: 'Off-list', url: 'https://other.example/x', description: 'Drop me' },
            ],
          },
        }),
        { status: 200 },
      );
    };

    const pagemapFetch: typeof fetch = async () =>
      new Response(
        '<!doctype html><html><head><meta property="og:title" content="Tokio Docs"></head><body></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );

    const config = loadConfig({ PORT: '0', SEARCH_BACKEND: 'brave', BRAVE_API_KEY: 'brave-key', CSE_BRIDGE_PAGEMAP: 'on' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: profilesFromYaml('docs:\n  sites: [docs.rs]\n', 'test.yml'),
      brave: new BraveClient({ apiKey: 'brave-key', timeoutMs: 5000, baseUrl: 'https://brave.test', fetchImpl: braveFetch }),
      pagemap: new PagemapClient({ maxUrls: 5, timeoutMs: 1000, budgetMs: 3000, ttlMs: 0, cacheMax: 10, fetchImpl: pagemapFetch }),
    });
    const { port } = await bridge.listen();
    try {
      // Liveness /healthz succeeds without hitting Brave API.
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(health.status, 200);
      const healthBody = await health.json();
      assert.equal(healthBody.status, 'ok');
      assert.equal(healthBody.backend, 'brave');

      // Deep /healthz?deep=1 probes Brave API.
      const deep = await fetch(`http://127.0.0.1:${port}/healthz?deep=1`);
      assert.equal(deep.status, 200);
      assert.equal((await deep.json()).brave.status, 'ok');

      // Web search + site filter + pagemap + spelling.
      const webRes = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=docs&q=tokio`);
      assert.equal(webRes.status, 200);
      assert.equal(webRes.headers.get(BACKEND_HEADER), 'brave');
      const webBody = await webRes.json();
      assert.equal(webBody.items.length, 1);
      assert.equal(webBody.items[0].link, 'https://docs.rs/tokio');
      assert.equal(webBody.items[0].pagemap.metatags[0]['og:title'], 'Tokio Docs');
      assert.equal(webBody.spelling.correctedQuery, 'corrected query');

      // Image search omits broken page-only result and maps dimensions.
      const imgRes = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=red+panda&searchType=image`);
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get(BACKEND_HEADER), 'brave');
      const imgBody = await imgRes.json();
      assert.equal(imgBody.items.length, 1);
      assert.equal(imgBody.items[0].link, 'https://cdn.example.com/panda.jpg');
      assert.equal(imgBody.items[0].image.contextLink, 'https://gallery.example/panda');
      assert.equal(imgBody.items[0].image.width, 1200);
      assert.equal(imgBody.items[0].image.height, 800);
    } finally {
      await bridge.close();
    }
  });
});

describe('CLI version and config errors', () => {
  let bin: string;
  let dir: string;
  const repo = join(import.meta.dirname, '..');

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'cse-cli-150-'));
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

  test('--version and --help match 1.5.0 and new env vars', () => {
    const ver = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), VERSION);
    assert.equal(ver.stdout.trim(), '1.5.0');

    const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    for (const key of ['SEARXNG_URLS', 'BRAVE_API_KEY', 'SEARCH_BACKEND', 'SEARCH_FALLBACK']) {
      assert.match(help.stdout, new RegExp(key));
    }
  });

  test('SEARCH_BACKEND=brave without BRAVE_API_KEY fails cleanly without a stack trace', () => {
    const r = spawnSync(process.execPath, [bin], {
      env: { ...process.env, SEARCH_BACKEND: 'brave', BRAVE_API_KEY: '' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /SEARCH_BACKEND=brave requires BRAVE_API_KEY/);
    assert.ok(!r.stderr.includes('at '), 'must not print a stack trace');
  });
});

describe('Review enhancement regressions', () => {
  test('cached ResultSet stays pinned to winning SearXNG URL on deep pages even after primary cooldown expires', async () => {
    let now = 1_000;
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const pageno = Number(url.searchParams.get('pageno') ?? '1');
      calls.push(`${url.origin}#p${pageno}`);
      if (url.origin === 'http://sx1.test' && now < 15_000) {
        return new Response('down', { status: 503 });
      }
      const offset = (pageno - 1) * 10;
      return searxngPayload(
        url.searchParams.get('q'),
        sampleResults(10, `https://${url.hostname}/p${pageno}-${offset}`),
      );
    };

    const c = new SearxngClient({
      baseUrls: ['http://sx1.test', 'http://sx2.test'],
      timeoutMs: 5000,
      cooldownMs: 10_000,
      nowFn: () => now,
      fetchImpl,
    });

    const p1 = await c.fetchWindow({ query: 'pinned', safesearch: 0 }, 1, 10);
    assert.equal(p1.backend, 'searxng (http://sx2.test)');
    assert.deepEqual(calls, ['http://sx1.test#p1', 'http://sx2.test#p1', 'http://sx2.test#p2']);

    // Primary's cooldown has now expired, but fetching start=11 stays pinned to sx2.
    calls.length = 0;
    now = 20_000;
    const p2 = await c.fetchWindow({ query: 'pinned', safesearch: 0 }, 11, 10);
    assert.equal(p2.backend, 'searxng (http://sx2.test)');
    assert.deepEqual(calls, ['http://sx2.test#p3']);
  });

  test('SEARCH_FALLBACK=brave skips cooled-down SearXNG during cooldown and recovers to SearXNG afterwards', async () => {
    let now = 1_000;
    let sxDown = true;
    const sxCalls: string[] = [];
    const braveCalls: string[] = [];

    const sxFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      sxCalls.push(url.origin);
      if (sxDown) return searxngPayload(url.searchParams.get('q'), [], [['brave', 'too many requests']]);
      return searxngPayload(url.searchParams.get('q'), sampleResults(12, 'https://sx.example'));
    };

    const braveClient = new BraveClient({
      apiKey: 'brave-key',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        braveCalls.push(url.pathname);
        return new Response(
          JSON.stringify({
            type: 'search',
            query: { original: 'q', more_results_available: false },
            web: {
              results: Array.from({ length: 12 }, (_, i) => ({
                title: `Brave ${i + 1}`,
                url: `https://brave.example/${i + 1}`,
                description: `Desc ${i + 1}`,
              })),
            },
          }),
          { status: 200 },
        );
      },
    });

    const c = new SearxngClient({
      baseUrls: ['http://sx1.test'],
      timeoutMs: 5000,
      cooldownMs: 10_000,
      nowFn: () => now,
      searchFallback: 'brave',
      braveClient,
      fetchImpl: sxFetch,
    });

    // 1. SearXNG blacks out -> enters cooldown -> Brave serves.
    const r1 = await c.fetchWindow({ query: 'q1', safesearch: 0 }, 1, 10);
    assert.equal(r1.backend, 'brave');
    assert.equal(sxCalls.length, 1);
    assert.equal(braveCalls.length, 1);

    // 2. Inside cooldown -> SearXNG is skipped completely -> Brave serves directly.
    now = 5_000;
    const r2 = await c.fetchWindow({ query: 'q2', safesearch: 0 }, 1, 10);
    assert.equal(r2.backend, 'brave');
    assert.equal(sxCalls.length, 1);
    assert.equal(braveCalls.length, 2);

    // 3. Cooldown expired & SearXNG recovered -> resumes SearXNG without hitting Brave.
    sxDown = false;
    now = 12_000;
    const r3 = await c.fetchWindow({ query: 'q3', safesearch: 0 }, 1, 10);
    assert.equal(r3.backend, 'searxng (http://sx1.test)');
    assert.equal(sxCalls.length, 2);
    assert.equal(braveCalls.length, 2);
  });

  test('all backends failing (SearXNG blackout + Brave error) combines details and degraded header', async () => {
    const c = new SearxngClient({
      baseUrls: ['http://sx1.test'],
      timeoutMs: 5000,
      searchFallback: 'brave',
      fetchImpl: async () => searxngPayload('q', [], [['brave', 'Suspended: too many requests']]),
      braveClient: new BraveClient({
        apiKey: 'brave-key',
        timeoutMs: 5000,
        baseUrl: 'https://brave.test',
        fetchImpl: async () =>
          new Response(JSON.stringify({ type: 'ErrorResponse', error: { code: 'RATE_LIMITED', detail: 'Quota hit' } }), {
            status: 429,
          }),
      }),
    });

    await assert.rejects(
      () => c.fetchWindow({ query: 'q', safesearch: 0 }, 1, 10),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === 429 &&
        err.detail.includes('Suspended: too many requests') &&
        err.detail.includes('Quota hit') &&
        (err.headers?.[DEGRADED_ENGINES_HEADER] ?? '').includes('brave: Suspended: too many requests'),
    );
  });

  test('pageno 1 with only empty-url entries + unresponsive_engines triggers blackout detection', async () => {
    const c = new SearxngClient({
      baseUrls: ['http://sx1.test'],
      timeoutMs: 5000,
      fetchImpl: async () => searxngPayload('q', [{ url: '' }], [['duckduckgo', 'CAPTCHA']]),
    });

    await assert.rejects(
      () => c.fetchWindow({ query: 'q', safesearch: 0 }, 1, 10),
      (err: unknown) => err instanceof ApiError && err.code === 429 && err.detail.includes('duckduckgo'),
    );
  });

  test('non-ASCII and very long degraded engine reasons are safely sanitized in HTTP headers', async () => {
    const longReason = `Ünîcødé error\r\ninjected: bad ${'x'.repeat(700)}`;
    const fetchImpl: typeof fetch = async () => searxngPayload('q', [], [['engineA', longReason]]);

    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx1.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrls: config.searxngUrls, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=test`);
      assert.equal(res.status, 503);
      const header = res.headers.get(DEGRADED_ENGINES_HEADER) ?? '';
      assert.ok(header.length > 0 && header.length <= 512, `header length ${header.length} exceeded 512`);
      assert.ok(/^[\x20-\x7e]+$/.test(header), 'header must be clean ASCII');
      assert.ok(header.endsWith('...'));
    } finally {
      await bridge.close();
    }
  });

  test('BraveClient decodes HTML entities cleanly so htmlTitle/htmlSnippet are never double-escaped', async () => {
    const braveClient = new BraveClient({
      apiKey: 'brave-key',
      timeoutMs: 5000,
      baseUrl: 'https://brave.test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            type: 'search',
            query: { original: 'devil', more_results_available: false },
            web: {
              results: [
                {
                  title: 'Devil&#x27;s Bridge &amp; &quot;Friends&quot;',
                  url: 'https://example.com/devil',
                  description: 'A &amp; B&#39;s guide',
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });

    const config = loadConfig({ PORT: '0', SEARCH_BACKEND: 'brave', BRAVE_API_KEY: 'brave-key' });
    const bridge = createBridge({ config, log: false, profiles: builtinProfiles(), brave: braveClient });
    const { port } = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=devil`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.items[0].title, 'Devil\'s Bridge & "Friends"');
      assert.equal(body.items[0].snippet, "A & B's guide");
      assert.equal(body.items[0].htmlTitle, 'Devil&#39;s Bridge &amp; &quot;Friends&quot;');
      assert.ok(!body.items[0].htmlTitle.includes('&amp;#'));
    } finally {
      await bridge.close();
    }
  });

  test('URL userinfo credentials are stripped from x-cse-bridge-backend and error envelopes', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'sx1.test') return new Response('down', { status: 503 });
      return searxngPayload('q', sampleResults(12));
    };

    const client = new SearxngClient({
      baseUrls: ['http://alice:supersecret@sx1.test', 'http://bob:anothersecret@sx2.test'],
      timeoutMs: 5000,
      fetchImpl,
    });

    const ok = await client.fetchWindow({ query: 'q', safesearch: 0 }, 1, 10);
    assert.equal(ok.backend, 'searxng (http://sx2.test)');
    assert.ok(!ok.backend.includes('bob') && !ok.backend.includes('anothersecret'));

    const failClient = new SearxngClient({
      baseUrls: ['http://alice:supersecret@sx1.test'],
      timeoutMs: 5000,
      fetchImpl: async () => new Response('down', { status: 503 }),
    });
    await assert.rejects(
      () => failClient.fetchWindow({ query: 'q', safesearch: 0 }, 1, 10),
      (err: unknown) => err instanceof ApiError && !err.detail.includes('supersecret') && !err.detail.includes('alice'),
    );
  });
});
