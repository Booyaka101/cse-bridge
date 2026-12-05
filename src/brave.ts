/**
 * Brave Search REST API v1 client (BYOK fallback or primary backend).
 *
 * Translates CSE-derived query options into Brave Web Search
 * (`/res/v1/web/search`) or Image Search (`/res/v1/images/search`) requests
 * and maps responses into `SearxngResult[]` so `map.ts` and `pagemap.ts` work
 * identically.
 */

import { backendUnavailable, rateLimited } from './errors.ts';
import { fetchBackendText, stripUrlCredentials, trimTrailingSlashes } from './http.ts';
import { decodeEntities } from './markup.ts';
import type { SafeLevel } from './params.ts';
import type { SearchOptions, SearxngResult } from './searxng.ts';

export const BRAVE_BASE_URL = 'https://api.search.brave.com';
export const BRAVE_WEB_MAX_COUNT = 20;
export const BRAVE_WEB_MAX_OFFSET = 9;
export const BRAVE_IMAGE_DEFAULT_COUNT = 100;
export const BRAVE_IMAGE_MAX_COUNT = 200;

/** Country codes accepted by Brave Search API's `country` parameter. */
const BRAVE_COUNTRIES = new Set([
  'AR', 'AU', 'AT', 'BE', 'BR', 'CA', 'CL', 'DK', 'FI', 'FR',
  'DE', 'GR', 'HK', 'IN', 'ID', 'IT', 'JP', 'KR', 'MY', 'MX',
  'NL', 'NZ', 'NO', 'CN', 'PL', 'PT', 'PH', 'RU', 'SA', 'ZA',
  'ES', 'SE', 'CH', 'TW', 'TR', 'GB', 'US', 'ALL',
]);

/** Language codes accepted by Brave Search API's `search_lang` parameter. */
const BRAVE_LANGUAGES = new Set([
  'ar', 'eu', 'bn', 'bg', 'ca', 'zh-hans', 'zh-hant', 'hr', 'cs', 'da',
  'nl', 'en', 'en-gb', 'et', 'fi', 'fr', 'gl', 'de', 'el', 'gu',
  'he', 'hi', 'hu', 'is', 'it', 'ja', 'jp', 'kn', 'ko', 'lv',
  'lt', 'ms', 'ml', 'mr', 'nb', 'pl', 'pt-br', 'pt-pt', 'pa', 'ro',
  'ru', 'sr', 'sk', 'sl', 'es', 'sv', 'ta', 'te', 'th', 'tr',
  'uk', 'vi',
]);

const LANGUAGE_ALIASES: Record<string, string> = {
  'zh-cn': 'zh-hans',
  'zh-sg': 'zh-hans',
  'zh-tw': 'zh-hant',
  'zh-hk': 'zh-hant',
  iw: 'he',
  no: 'nb',
  pt: 'pt-pt',
};

export type BraveFreshness = 'pd' | 'pw' | 'pm' | 'py';
export type BraveSafeSearch = 'off' | 'moderate' | 'strict';

export interface BraveClientOptions {
  apiKey: string;
  timeoutMs: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface BravePageResult {
  results: SearxngResult[];
  corrections: string[];
  moreAvailable: boolean;
}

/** Map SearXNG / CSE safesearch onto Brave's values. Image search only accepts off|strict. */
export function safesearchToBrave(
  safe: 0 | 1 | 2 | SafeLevel,
  searchType?: 'image',
): BraveSafeSearch {
  const numeric = typeof safe === 'number' ? safe : safe === 'off' ? 0 : safe === 'medium' ? 1 : 2;
  if (searchType === 'image') return numeric === 0 ? 'off' : 'strict';
  if (numeric === 0) return 'off';
  if (numeric === 1) return 'moderate';
  return 'strict';
}

/** Map `dateRestrict` timeRange onto Brave's `freshness` buckets. */
export function timeRangeToFreshness(
  timeRange: 'day' | 'week' | 'month' | 'year' | null | undefined,
): BraveFreshness | undefined {
  switch (timeRange) {
    case 'day':
      return 'pd';
    case 'week':
      return 'pw';
    case 'month':
      return 'pm';
    case 'year':
      return 'py';
    default:
      return undefined;
  }
}

/** Normalize a Google `gl` / country code onto Brave's supported `country` enum. */
export function countryToBrave(country: string | undefined): string | undefined {
  if (!country) return undefined;
  const upper = country.trim().toUpperCase();
  const normalized = upper === 'UK' ? 'GB' : upper;
  return BRAVE_COUNTRIES.has(normalized) ? normalized : undefined;
}

/** Normalize a CSE `lr`/`hl`/profile language onto Brave's supported `search_lang` enum. */
export function languageToBrave(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const lower = language.trim().toLowerCase().replace(/_/g, '-');
  if (lower.length === 0) return undefined;
  const aliased = LANGUAGE_ALIASES[lower] ?? lower;
  if (BRAVE_LANGUAGES.has(aliased)) return aliased;
  const base = aliased.split('-')[0] ?? '';
  const baseAliased = LANGUAGE_ALIASES[base] ?? base;
  return BRAVE_LANGUAGES.has(baseAliased) ? baseAliased : undefined;
}

function isImageSearch(opts: Pick<SearchOptions, 'searchType' | 'categories'>): boolean {
  return opts.searchType === 'image' || (opts.categories?.includes('images') ?? false);
}

/**
 * Build the Brave Search API URL for a page request, or `null` when the
 * requested page is outside Brave's pagination range (web offset > 9, or
 * image pageno > 1 since Brave Image Search has no offset parameter).
 */
export function buildBraveSearchUrl(
  baseUrl: string,
  opts: Pick<SearchOptions, 'query' | 'pageno' | 'country' | 'language' | 'safesearch' | 'timeRange' | 'searchType' | 'categories'> & {
    count?: number;
  },
): string | null {
  const cleanBase = trimTrailingSlashes(baseUrl);
  const image = isImageSearch(opts);
  const country = countryToBrave(opts.country);
  const searchLang = languageToBrave(opts.language);

  if (image) {
    if (opts.pageno > 1) return null;
    const url = new URL(`${cleanBase}/res/v1/images/search`);
    url.searchParams.set('q', opts.query);
    url.searchParams.set('safesearch', safesearchToBrave(opts.safesearch, 'image'));
    url.searchParams.set(
      'count',
      String(Math.min(BRAVE_IMAGE_MAX_COUNT, Math.max(1, opts.count ?? BRAVE_IMAGE_DEFAULT_COUNT))),
    );
    if (country) url.searchParams.set('country', country);
    if (searchLang) url.searchParams.set('search_lang', searchLang);
    return url.toString();
  }

  const offset = opts.pageno - 1;
  if (offset < 0 || offset > BRAVE_WEB_MAX_OFFSET) return null;

  const url = new URL(`${cleanBase}/res/v1/web/search`);
  url.searchParams.set('q', opts.query);
  url.searchParams.set(
    'count',
    String(Math.min(BRAVE_WEB_MAX_COUNT, Math.max(1, opts.count ?? BRAVE_WEB_MAX_COUNT))),
  );
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('safesearch', safesearchToBrave(opts.safesearch));
  url.searchParams.set('text_decorations', 'false');
  if (country) url.searchParams.set('country', country);
  if (searchLang) url.searchParams.set('search_lang', searchLang);
  const freshness = timeRangeToFreshness(opts.timeRange);
  if (freshness) url.searchParams.set('freshness', freshness);
  return url.toString();
}

function extractCorrections(queryObj: unknown): string[] {
  if (queryObj === null || typeof queryObj !== 'object') return [];
  const q = queryObj as Record<string, unknown>;
  const altered = typeof q['altered'] === 'string' ? q['altered'].trim() : '';
  const original = typeof q['original'] === 'string' ? q['original'].trim() : '';
  if (altered.length > 0 && altered !== original) return [altered];
  return [];
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function cleanText(v: unknown): string | undefined {
  const raw = nonEmptyString(v);
  if (raw === undefined) return undefined;
  const decoded = decodeEntities(raw).trim();
  return decoded.length > 0 ? decoded : undefined;
}

/** Map a Brave `/res/v1/web/search` JSON payload into `SearxngResult[]`. */
export function mapBraveWebResults(payload: unknown): BravePageResult {
  if (payload === null || typeof payload !== 'object') {
    throw backendUnavailable('Brave Search API returned an invalid JSON payload.');
  }
  const obj = payload as Record<string, unknown>;
  if (obj['type'] === 'ErrorResponse') {
    throw backendUnavailable('Brave Search API returned an error payload.');
  }

  const corrections = extractCorrections(obj['query']);
  const queryObj = obj['query'] !== null && typeof obj['query'] === 'object' ? (obj['query'] as Record<string, unknown>) : undefined;
  const moreAvailable = queryObj?.['more_results_available'] !== false;

  const web = obj['web'];
  if (web === undefined || web === null) {
    return { results: [], corrections, moreAvailable: false };
  }
  if (typeof web !== 'object' || !Array.isArray((web as Record<string, unknown>)['results'])) {
    throw backendUnavailable("Brave Search API returned JSON without a 'web.results' array.");
  }

  const rawResults = (web as { results: unknown[] }).results;
  const results: SearxngResult[] = [];
  for (const entry of rawResults) {
    if (entry === null || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const url = nonEmptyString(r['url']);
    if (url === undefined) continue;

    const title = cleanText(r['title']);
    const extra = Array.isArray(r['extra_snippets']) ? cleanText(r['extra_snippets'][0]) : undefined;
    const content = cleanText(r['description']) ?? extra;
    const publishedDate = nonEmptyString(r['page_age']);

    results.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(publishedDate !== undefined ? { publishedDate } : {}),
      engine: 'brave',
      engines: ['brave'],
    });
  }

  return {
    results,
    corrections,
    moreAvailable: moreAvailable && results.length > 0,
  };
}

/** Map a Brave `/res/v1/images/search` JSON payload into `SearxngResult[]`. */
export function mapBraveImageResults(payload: unknown): BravePageResult {
  if (payload === null || typeof payload !== 'object') {
    throw backendUnavailable('Brave Search API returned an invalid JSON payload.');
  }
  const obj = payload as Record<string, unknown>;
  if (obj['type'] === 'ErrorResponse') {
    throw backendUnavailable('Brave Search API returned an error payload.');
  }
  if (!Array.isArray(obj['results'])) {
    throw backendUnavailable("Brave Search API returned JSON without a 'results' array.");
  }

  const corrections = extractCorrections(obj['query']);
  const results: SearxngResult[] = [];

  for (const entry of obj['results']) {
    if (entry === null || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const url = nonEmptyString(r['url']);
    if (url === undefined) continue;

    const title = cleanText(r['title']);
    const props = r['properties'] !== null && typeof r['properties'] === 'object'
      ? (r['properties'] as Record<string, unknown>)
      : undefined;
    const thumb = r['thumbnail'] !== null && typeof r['thumbnail'] === 'object'
      ? (r['thumbnail'] as Record<string, unknown>)
      : undefined;

    const imgSrc = nonEmptyString(props?.['url']);
    const thumbnailSrc = nonEmptyString(thumb?.['src']);
    const width = props?.['width'];
    const height = props?.['height'];
    const resolution =
      typeof width === 'number' && typeof height === 'number' && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
        ? `${Math.round(width)} x ${Math.round(height)}`
        : undefined;
    const publishedDate = nonEmptyString(r['page_fetched']);

    results.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(imgSrc !== undefined ? { img_src: imgSrc } : {}),
      ...(thumbnailSrc !== undefined ? { thumbnail_src: thumbnailSrc } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
      ...(publishedDate !== undefined ? { publishedDate } : {}),
      category: 'images',
      engine: 'brave',
      engines: ['brave'],
    });
  }

  // Image search has no offset pagination; page 1 returns up to `count` items.
  return { results, corrections, moreAvailable: false };
}

function formatBraveError(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; detail?: unknown } };
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
    const detail = typeof parsed?.error?.detail === 'string' ? parsed.error.detail : undefined;
    if (code && detail) return `Brave Search API returned HTTP ${status} (${code}): ${detail}`;
    if (detail) return `Brave Search API returned HTTP ${status}: ${detail}`;
    if (code) return `Brave Search API returned HTTP ${status} (${code}).`;
  } catch {
    // Fall through to status summary when body is not JSON.
  }
  return `Brave Search API returned HTTP ${status}.`;
}

export class BraveClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: BraveClientOptions) {
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs;
    this.baseUrl = trimTrailingSlashes(opts.baseUrl ?? BRAVE_BASE_URL);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Fetch one page of web or image results from Brave Search REST API v1. */
  async searchPage(opts: SearchOptions): Promise<BravePageResult> {
    const url = buildBraveSearchUrl(this.baseUrl, opts);
    if (url === null) {
      return { results: [], corrections: [], moreAvailable: false };
    }

    const displayBase = stripUrlCredentials(this.baseUrl);
    const res = await fetchBackendText({
      fetchImpl: this.fetchImpl,
      url,
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': this.apiKey,
      },
      timeoutMs: this.timeoutMs,
      label: `Brave Search API at ${displayBase}`,
    });

    if (res.status === 429) {
      throw rateLimited(formatBraveError(res.status, res.body));
    }
    if (!res.ok) {
      throw backendUnavailable(formatBraveError(res.status, res.body));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw backendUnavailable(`Brave Search API at ${displayBase} returned a body that is not JSON.`);
    }

    return isImageSearch(opts) ? mapBraveImageResults(parsed) : mapBraveWebResults(parsed);
  }
}
