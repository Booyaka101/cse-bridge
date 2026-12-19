/**
 * Google `?fields=` partial-response parser, validator, recursive projector,
 * pagemap fetch skip, cache sharing across masks, and byte-identical baseline.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { fieldsNeedsPagemap, parseFields, projectFields } from '../src/fields.ts';
import { PagemapClient } from '../src/pagemap.ts';
import { parseParams } from '../src/params.ts';
import { builtinProfiles } from '../src/profiles.ts';
import { SearxngClient, type SearxngResult } from '../src/searxng.ts';
import { createBridge } from '../src/server.ts';

function sampleResponse() {
  return {
    kind: 'customsearch#search' as const,
    url: {
      type: 'application/json',
      template: 'https://www.googleapis.com/customsearch/v1?q={searchTerms}',
    },
    queries: {
      request: [
        {
          title: 'Google Custom Search - rust async',
          totalResults: '2',
          searchTerms: 'rust async',
          count: 2,
          startIndex: 1,
          inputEncoding: 'utf8',
          outputEncoding: 'utf8',
          safe: 'off',
          cx: 'default',
        },
      ],
    },
    searchInformation: {
      searchTime: 0,
      formattedSearchTime: '0.00',
      totalResults: '2',
      formattedTotalResults: '2',
    },
    items: [
      {
        kind: 'customsearch#result' as const,
        title: 'Tokio Runtime',
        htmlTitle: 'Tokio Runtime',
        link: 'https://tokio.rs',
        displayLink: 'tokio.rs',
        snippet: 'Async runtime for Rust',
        htmlSnippet: 'Async runtime for Rust',
        formattedUrl: 'https://tokio.rs',
        htmlFormattedUrl: 'https://tokio.rs',
        image: {
          contextLink: 'https://tokio.rs/docs',
          width: 1200,
          height: 630,
        },
        pagemap: {
          metatags: [{ 'og:title': 'Tokio', 'article:published_time': '2026-01-01' }],
          cse_image: [{ src: 'https://tokio.rs/logo.png' }],
        },
      },
      {
        kind: 'customsearch#result' as const,
        title: 'Async Book',
        htmlTitle: 'Async Book',
        link: 'https://rust-lang.github.io/async-book/',
        displayLink: 'rust-lang.github.io',
        snippet: 'Asynchronous Programming in Rust',
        htmlSnippet: 'Asynchronous Programming in Rust',
        formattedUrl: 'https://rust-lang.github.io/async-book/',
        htmlFormattedUrl: 'https://rust-lang.github.io/async-book/',
      },
    ],
  };
}

describe('parseFields grammar and validation', () => {
  test('accepts commas, slash paths, parenthesized sub-selectors, wildcards, and metatag colons', () => {
    for (const valid of [
      'kind',
      'kind,items',
      'searchInformation/totalResults',
      'queries/request/searchTerms',
      'items(title,link,image(width,height))',
      'queries(request(searchTerms))',
      'searchInformation/totalResults,items(title,link)',
      'searchInformation/totalResults, items(title, link)',
      '*',
      'items(*)',
      'items/*/src',
      'items/image(width,height)',
      'items(pagemap(metatags(og:title,article:published_time)))',
      'items/title,items/link',
      'items(title),items(link)',
    ]) {
      assert.ok(parseFields(valid), `should parse: ${valid}`);
    }
  });

  test('rejects malformed masks with Google 400 INVALID_ARGUMENT', () => {
    const invalidCases = [
      '',
      '   ',
      'items(title,link',
      'items(title))',
      '()',
      'items()',
      '(title,link)',
      'kind,',
      ',kind',
      'kind,,items',
      'items(title,)',
      'items(,title)',
      'searchInformation/',
      '/searchInformation',
      'searchInformation//totalResults',
      'items/(title)',
      'items(title)/link',
      'items title',
      'items.title',
      'items[0]',
      'items$foo',
      'item*',
      '*item',
      `${'a('.repeat(40)}b${')'.repeat(40)}`,
    ];

    for (const bad of invalidCases) {
      assert.throws(
        () => parseFields(bad),
        (err: unknown) => {
          assert.ok(err instanceof ApiError, `expected ApiError for ${JSON.stringify(bad)}`);
          assert.equal(err.code, 400);
          assert.equal(err.status, 'INVALID_ARGUMENT');
          assert.equal(err.reason, 'badRequest');
          assert.equal(err.location, 'fields');
          return true;
        },
        `must reject ${JSON.stringify(bad)}`,
      );
    }
  });

  test('parseParams validates fields and leaves omitted fields undefined', () => {
    assert.equal(parseParams(new URLSearchParams('q=rust&cx=default')).fields, undefined);
    assert.equal(
      parseParams(new URLSearchParams('q=rust&cx=default&fields=items(title,link)')).fields,
      'items(title,link)',
    );
    assert.throws(
      () => parseParams(new URLSearchParams('q=rust&cx=default&fields=items(title')),
      (err: unknown) => err instanceof ApiError && err.code === 400 && err.status === 'INVALID_ARGUMENT',
    );
  });
});

describe('fieldsNeedsPagemap', () => {
  test('returns false when pagemap is excluded', () => {
    for (const mask of [
      'kind',
      'searchInformation/totalResults',
      'queries/request/searchTerms',
      'items(title,link)',
      'items(title,link,image(width,height))',
      'items/title,items/link',
      '*/title',
    ]) {
      assert.equal(fieldsNeedsPagemap(parseFields(mask)), false, `${mask} must not need pagemap`);
    }
  });

  test('returns true when pagemap is selected directly, nested, or via wildcard', () => {
    for (const mask of [
      '*',
      'kind,items',
      'items',
      'items(*)',
      'items(title,pagemap)',
      'items(pagemap/metatags)',
      'items/pagemap/cse_image/src',
      '*/pagemap',
      '*(pagemap)',
    ]) {
      assert.equal(fieldsNeedsPagemap(parseFields(mask)), true, `${mask} must need pagemap`);
    }
  });
});

describe('projectFields', () => {
  test('fields=* returns full response', () => {
    const src = sampleResponse();
    assert.deepEqual(projectFields(src, parseFields('*')), src);
  });

  test('projects slash paths and parenthesized array sub-selections identically', () => {
    const src = sampleResponse();
    assert.deepEqual(projectFields(src, parseFields('searchInformation/totalResults,items(title,link)')), {
      searchInformation: { totalResults: '2' },
      items: [
        { title: 'Tokio Runtime', link: 'https://tokio.rs' },
        { title: 'Async Book', link: 'https://rust-lang.github.io/async-book/' },
      ],
    });

    assert.deepEqual(
      projectFields(src, parseFields('queries/request/searchTerms')),
      projectFields(src, parseFields('queries(request(searchTerms))')),
    );
    assert.deepEqual(projectFields(src, parseFields('queries/request/searchTerms')), {
      queries: { request: [{ searchTerms: 'rust async' }] },
    });
  });

  test('merges overlapping paths cleanly', () => {
    const src = sampleResponse();
    assert.deepEqual(
      projectFields(src, parseFields('items/title,items/link,items(image/width),items(image/height)')),
      {
        items: [
          { title: 'Tokio Runtime', link: 'https://tokio.rs', image: { width: 1200, height: 630 } },
          { title: 'Async Book', link: 'https://rust-lang.github.io/async-book/' },
        ],
      },
    );
  });

  test('omits nonexistent keys and empty projected objects/items without inventing nulls', () => {
    const src = sampleResponse();
    assert.deepEqual(projectFields(src, parseFields('items(nonexistent)')), {});
    assert.deepEqual(projectFields(src, parseFields('items(title,image(nonexistent))')), {
      items: [{ title: 'Tokio Runtime' }, { title: 'Async Book' }],
    });
    assert.deepEqual(projectFields(src, parseFields('items(title,image)')), {
      items: [
        {
          title: 'Tokio Runtime',
          image: { contextLink: 'https://tokio.rs/docs', width: 1200, height: 630 },
        },
        { title: 'Async Book' },
      ],
    });
    assert.deepEqual(projectFields(src, parseFields('kind/nonexistent')), {});
  });

  test('preserves falsy primitives like searchTime: 0 and colon metatag keys', () => {
    const src = sampleResponse();
    assert.deepEqual(
      projectFields(src, parseFields('searchInformation/searchTime,items(pagemap(metatags(og:title)))')),
      {
        searchInformation: { searchTime: 0 },
        items: [{ pagemap: { metatags: [{ 'og:title': 'Tokio' }] } }],
      },
    );
  });
});

describe('?fields= HTTP integration, pagemap skip, cache sharing, and baseline parity', () => {
  const sampleResults: SearxngResult[] = [
    { url: 'https://tokio.rs', title: 'Tokio', content: 'Async runtime' },
    { url: 'https://docs.rs/tokio', title: 'Tokio Docs', content: 'API reference' },
  ];

  function fakeSearxng(onFetch?: () => void): typeof fetch {
    return async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/') return new Response('<html>ok</html>', { status: 200 });
      onFetch?.();
      const pageno = Number(url.searchParams.get('pageno') ?? '1');
      return new Response(
        JSON.stringify({
          query: url.searchParams.get('q'),
          results: pageno === 1 ? sampleResults : [],
          answers: [],
          corrections: [],
          infoboxes: [],
          suggestions: [],
          unresponsive_engines: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
  }

  test('worked example projects response, skips pagemap when excluded, and shares backend cache across masks', async () => {
    let backendFetches = 0;
    let pagemapFetches = 0;

    const pagemapFetch: typeof fetch = async () => {
      pagemapFetches++;
      return new Response(
        '<!doctype html><html><head><meta property="og:title" content="OG Tokio"></head><body></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx.test', CSE_BRIDGE_PAGEMAP: 'on' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({
        baseUrl: config.searxngUrl,
        timeoutMs: config.timeoutMs,
        fetchImpl: fakeSearxng(() => {
          backendFetches++;
        }),
      }),
      pagemap: new PagemapClient({
        maxUrls: 10,
        timeoutMs: 1000,
        budgetMs: 3000,
        ttlMs: 0,
        cacheMax: 10,
        fetchImpl: pagemapFetch,
      }),
    });

    const { port } = await bridge.listen();
    try {
      // 1. Mask excluding pagemap -> 0 pagemap fetches, exact projected shape.
      const res1 = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust+async&fields=searchInformation/totalResults,items(title,link)`,
      );
      assert.equal(res1.status, 200);
      assert.equal(pagemapFetches, 0, 'pagemap must be skipped when excluded by fields=');
      const body1 = await res1.json();
      assert.deepEqual(body1, {
        searchInformation: { totalResults: '2' },
        items: [
          { title: 'Tokio', link: 'https://tokio.rs' },
          { title: 'Tokio Docs', link: 'https://docs.rs/tokio' },
        ],
      });
      const fetchesAfterFirst = backendFetches;

      // 2. Different fields= mask for the same query shares cached results (0 new backend fetches).
      const res2 = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust+async&fields=items(title,pagemap/metatags)`,
      );
      assert.equal(res2.status, 200);
      assert.equal(backendFetches, fetchesAfterFirst, 'fields= must not split result-set cache key');
      assert.equal(pagemapFetches, 2, 'pagemap must run when fields= selects pagemap');
      const body2 = await res2.json();
      assert.deepEqual(body2, {
        items: [
          { title: 'Tokio', pagemap: { metatags: [{ 'og:title': 'OG Tokio' }] } },
          { title: 'Tokio Docs', pagemap: { metatags: [{ 'og:title': 'OG Tokio' }] } },
        ],
      });

      // 3. Invalid fields= over HTTP returns Google's 400 INVALID_ARGUMENT envelope.
      const bad = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust+async&fields=items(title`,
      );
      assert.equal(bad.status, 400);
      const errBody = await bad.json();
      assert.equal(errBody.error.code, 400);
      assert.equal(errBody.error.status, 'INVALID_ARGUMENT');
      assert.equal(errBody.error.errors[0].reason, 'badRequest');
      assert.equal(errBody.error.errors[0].location, 'fields');
    } finally {
      await bridge.close();
    }
  });

  test('omitting fields returns byte-identical SearXNG baseline with no extra keys or headers', async () => {
    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({
        baseUrl: config.searxngUrl,
        timeoutMs: config.timeoutMs,
        fetchImpl: fakeSearxng(),
      }),
    });

    const { port } = await bridge.listen();
    try {
      const resA = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust+async`);
      const resB = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=rust+async&fields=*`);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      assert.equal(resA.headers.get('x-cse-bridge-backend'), null);
      assert.equal(resA.headers.get('x-cse-bridge-img-filtered'), null);

      const bodyA = await resA.json();
      const bodyB = await resB.json();
      // Normalize searchTime before byte-comparing JSON serialization.
      bodyA.searchInformation.searchTime = 0;
      bodyA.searchInformation.formattedSearchTime = '0.00';
      bodyB.searchInformation.searchTime = 0;
      bodyB.searchInformation.formattedSearchTime = '0.00';
      assert.equal(JSON.stringify(bodyA), JSON.stringify(bodyB));
      assert.deepEqual(Object.keys(bodyA), ['kind', 'url', 'queries', 'searchInformation', 'items']);
    } finally {
      await bridge.close();
    }
  });
});
