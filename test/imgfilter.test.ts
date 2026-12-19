/**
 * Deterministic `imgSize` and `imgType=animated` post-filtering, `filetype:gif`
 * query hint, unsized-candidate fallback rule, and `x-cse-bridge-img-filtered`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.ts';
import {
  filterImageResults,
  IMG_FILTERED_HEADER,
  isAnimatedImageResult,
  matchesImgSize,
} from '../src/map.ts';
import { buildQueryString } from '../src/params.ts';
import { builtinProfiles } from '../src/profiles.ts';
import { SearxngClient, type SearxngResult } from '../src/searxng.ts';
import { createBridge } from '../src/server.ts';
import { cseParams } from './helpers.ts';

function img(over: Partial<SearxngResult> & { img_src: string }): SearxngResult {
  return {
    url: 'https://example.com/page',
    title: 'Sample',
    ...over,
  };
}

describe('matchesImgSize band boundaries', () => {
  test('every Google imgSize band matches exact max(width, height) boundaries', () => {
    assert.equal(matchesImgSize(64, 64, 'icon'), true);
    assert.equal(matchesImgSize(128, 96, 'icon'), true);
    assert.equal(matchesImgSize(129, 64, 'icon'), false);

    assert.equal(matchesImgSize(128, 128, 'small'), true);
    assert.equal(matchesImgSize(400, 300, 'small'), true);
    assert.equal(matchesImgSize(300, 401, 'small'), false);

    assert.equal(matchesImgSize(400, 400, 'medium'), false);
    assert.equal(matchesImgSize(401, 200, 'medium'), true);
    assert.equal(matchesImgSize(800, 600, 'medium'), true);
    assert.equal(matchesImgSize(801, 600, 'medium'), false);

    assert.equal(matchesImgSize(800, 800, 'large'), false);
    assert.equal(matchesImgSize(801, 600, 'large'), true);
    assert.equal(matchesImgSize(1600, 900, 'large'), true);
    assert.equal(matchesImgSize(1601, 900, 'large'), false);

    assert.equal(matchesImgSize(1600, 1200, 'xlarge'), false);
    assert.equal(matchesImgSize(1601, 1200, 'xlarge'), true);
    assert.equal(matchesImgSize(2400, 1600, 'xlarge'), true);
    assert.equal(matchesImgSize(2401, 1600, 'xlarge'), false);

    assert.equal(matchesImgSize(2400, 2400, 'xxlarge'), false);
    assert.equal(matchesImgSize(2401, 1800, 'xxlarge'), true);
    assert.equal(matchesImgSize(4096, 2160, 'xxlarge'), true);
    assert.equal(matchesImgSize(4097, 2160, 'xxlarge'), false);

    assert.equal(matchesImgSize(4096, 4096, 'huge'), false);
    assert.equal(matchesImgSize(4097, 3000, 'huge'), true);
  });
});

describe('filterImageResults unsized fallback and imgType=animated', () => {
  test('drops unsized results when sized matches survive', () => {
    const candidates = [
      img({ img_src: 'https://cdn.example.com/icon.png', resolution: '64 x 64' }),
      img({ img_src: 'https://cdn.example.com/large1.jpg', resolution: '1280 x 720' }),
      img({ img_src: 'https://cdn.example.com/large2.jpg', resolution: '1024 x 768' }),
      img({ img_src: 'https://cdn.example.com/unsized.jpg' }),
    ];
    const out = filterImageResults(candidates, { imgSize: 'large' });
    assert.deepEqual(
      out.results.map((r) => r.img_src),
      ['https://cdn.example.com/large1.jpg', 'https://cdn.example.com/large2.jpg'],
    );
    assert.equal(out.filtered, 2);
  });

  test('keeps unsized results as fallback when no sized results survive', () => {
    const candidates = [
      img({ img_src: 'https://cdn.example.com/small.png', resolution: '320 x 240' }),
      img({ img_src: 'https://cdn.example.com/unsized1.jpg' }),
      img({ img_src: 'https://cdn.example.com/unsized2.jpg' }),
    ];
    const out = filterImageResults(candidates, { imgSize: 'huge' });
    assert.deepEqual(
      out.results.map((r) => r.img_src),
      ['https://cdn.example.com/unsized1.jpg', 'https://cdn.example.com/unsized2.jpg'],
    );
    assert.equal(out.filtered, 1);

    // When an engine never reports dimensions at all, all results survive with 0 filtered.
    const allUnsized = [
      img({ img_src: 'https://cdn.example.com/u1.jpg' }),
      img({ img_src: 'https://cdn.example.com/u2.jpg' }),
    ];
    const outUnsized = filterImageResults(allUnsized, { imgSize: 'large' });
    assert.equal(outUnsized.results.length, 2);
    assert.equal(outUnsized.filtered, 0);
  });

  test('drops all results when every candidate is sized and outside target band', () => {
    const candidates = [
      img({ img_src: 'https://cdn.example.com/a.jpg', resolution: '800 x 600' }),
      img({ img_src: 'https://cdn.example.com/b.jpg', resolution: '640 x 480' }),
    ];
    const out = filterImageResults(candidates, { imgSize: 'huge' });
    assert.equal(out.results.length, 0);
    assert.equal(out.filtered, 2);
  });

  test('isAnimatedImageResult detects image/gif, .gif URLs, and animated .webp indicators', () => {
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/x', img_format: 'gif' })), true);
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/x', img_format: 'image/gif' })), true);
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/cat.GIF?v=1' })), true);
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://media.giphy.com/media/1/animated.webp' })), true);
    assert.equal(
      isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/loop.webp', title: 'Animated loop' })),
      true,
    );
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/photo.jpg', img_format: 'jpg' })), false);
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/static.webp', img_format: 'webp' })), false);
    assert.equal(isAnimatedImageResult(img({ img_src: 'https://cdn.example.com/pic.png', img_format: 'png' })), false);
  });

  test('combines imgType=animated and imgSize in order', () => {
    const candidates = [
      img({ img_src: 'https://cdn.example.com/static-large.jpg', img_format: 'jpg', resolution: '1200 x 800' }),
      img({ img_src: 'https://cdn.example.com/small.gif', img_format: 'gif', resolution: '300 x 200' }),
      img({ img_src: 'https://cdn.example.com/large.gif', img_format: 'gif', resolution: '1000 x 800' }),
    ];
    const out = filterImageResults(candidates, { imgType: 'animated', imgSize: 'large' });
    assert.deepEqual(out.results.map((r) => r.img_src), ['https://cdn.example.com/large.gif']);
    assert.equal(out.filtered, 2);
  });

  test('buildQueryString appends filetype:gif hint only for image + imgType=animated when fileType is unset', () => {
    assert.equal(
      buildQueryString(cseParams({ q: 'cat', searchType: 'image', imgType: 'animated' }), undefined),
      'cat filetype:gif',
    );
    assert.equal(
      buildQueryString(cseParams({ q: 'cat filetype:gif', searchType: 'image', imgType: 'animated' }), undefined),
      'cat filetype:gif',
    );
    assert.equal(
      buildQueryString(cseParams({ q: 'cat', searchType: 'image', imgType: 'animated', fileType: 'webp' }), undefined),
      'cat filetype:webp',
    );
    assert.equal(
      buildQueryString(cseParams({ q: 'cat', imgType: 'animated' }), undefined),
      'cat',
    );
  });
});

describe('imgSize and imgType=animated HTTP integration', () => {
  test('filters mixed sizes, emits x-cse-bridge-img-filtered, and sends filetype:gif for animated', async () => {
    const queriesSent: string[] = [];
    const mixed: SearxngResult[] = [
      img({ img_src: 'https://cdn.example.com/icon.png', resolution: '96 x 96', img_format: 'png' }),
      img({ img_src: 'https://cdn.example.com/med.jpg', resolution: '640 x 480', img_format: 'jpg' }),
      img({ img_src: 'https://cdn.example.com/large.jpg', resolution: '1280 x 720', img_format: 'jpg' }),
      img({ img_src: 'https://cdn.example.com/dance.gif', resolution: '500 x 500', img_format: 'gif' }),
      img({ img_src: 'https://cdn.example.com/huge.png', resolution: '5000 x 3000', img_format: 'png' }),
    ];

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/') return new Response('<html>ok</html>', { status: 200 });
      const pageno = Number(url.searchParams.get('pageno') ?? '1');
      queriesSent.push(url.searchParams.get('q') ?? '');
      return new Response(
        JSON.stringify({
          query: url.searchParams.get('q'),
          results: pageno === 1 ? mixed : [],
          answers: [],
          corrections: [],
          infoboxes: [],
          suggestions: [],
          unresponsive_engines: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const config = loadConfig({ PORT: '0', SEARXNG_URL: 'http://sx.test' });
    const bridge = createBridge({
      config,
      log: false,
      profiles: builtinProfiles(),
      client: new SearxngClient({ baseUrl: config.searxngUrl, timeoutMs: config.timeoutMs, fetchImpl }),
    });
    const { port } = await bridge.listen();
    try {
      // 1. Plain image search: no filter header, all 5 results returned.
      const plain = await fetch(`http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=cats&searchType=image`);
      assert.equal(plain.status, 200);
      assert.equal(plain.headers.get(IMG_FILTERED_HEADER), null);
      assert.equal((await plain.json()).items.length, 5);

      // 2. imgSize=large: keeps only 1280x720, emits x-cse-bridge-img-filtered: 4.
      const large = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=cats&searchType=image&imgSize=large`,
      );
      assert.equal(large.status, 200);
      assert.equal(large.headers.get(IMG_FILTERED_HEADER), '4');
      const largeBody = await large.json();
      assert.equal(largeBody.items.length, 1);
      assert.equal(largeBody.items[0].link, 'https://cdn.example.com/large.jpg');
      assert.equal(largeBody.searchInformation.totalResults, '1');

      // 3. imgType=animated: sends filetype:gif hint, keeps only dance.gif, emits x-cse-bridge-img-filtered: 4.
      queriesSent.length = 0;
      const anim = await fetch(
        `http://127.0.0.1:${port}/customsearch/v1?key=k&cx=default&q=cats&searchType=image&imgType=animated`,
      );
      assert.equal(anim.status, 200);
      assert.equal(anim.headers.get(IMG_FILTERED_HEADER), '4');
      assert.ok(queriesSent.some((q) => q.includes('filetype:gif')), 'animated query must include filetype:gif hint');
      const animBody = await anim.json();
      assert.equal(animBody.items.length, 1);
      assert.equal(animBody.items[0].link, 'https://cdn.example.com/dance.gif');
      assert.equal(animBody.items[0].mime, 'image/gif');
    } finally {
      await bridge.close();
    }
  });
});
