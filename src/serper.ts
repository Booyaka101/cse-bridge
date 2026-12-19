/**
 * Serper.dev Google SERP API client (optional BYOK primary or fallback backend).
 *
 * Calls `POST /search` (web) and `POST /images` (image search) with `X-API-KEY`
 * and maps Serper's `organic[]` and `images[]` into `SearxngResult[]` so
 * `map.ts`, site post-filtering, image post-filtering, and `pagemap.ts` work
 * identically.
 */

import { backendUnavailable } from './errors.ts';
import {
  ApiBackendClient,
  assertJsonObject,
  buildWebResult,
  cleanText,
  formatResolution,
  isImageSearch,
  nonEmptyString,
  normalizeCountryCode,
  positiveInt,
  type ApiBackendClientOptions,
} from './http.ts';
import type { SearchOptions, SearxngResult } from './searxng.ts';

export const SERPER_BASE_URL = 'https://google.serper.dev';
export const SERPER_DEFAULT_NUM = 20;
export const SERPER_MAX_NUM = 100;
export const SERPER_MAX_PAGE = 10;

export type SerperTbs = 'qdr:d' | 'qdr:w' | 'qdr:m' | 'qdr:y';
export type SerperClientOptions = ApiBackendClientOptions;

export interface SerperPageResult {
  results: SearxngResult[];
  corrections: string[];
  moreAvailable: boolean;
}

export interface SerperRequestBody {
  q: string;
  num: number;
  page: number;
  gl?: string;
  hl?: string;
  tbs?: SerperTbs;
}

const SERPER_TBS_BY_RANGE: Record<'day' | 'week' | 'month' | 'year', SerperTbs> = {
  day: 'qdr:d',
  week: 'qdr:w',
  month: 'qdr:m',
  year: 'qdr:y',
};

/** Map `dateRestrictToTimeRange` buckets onto Google/Serper `tbs` clauses. */
export function timeRangeToSerperTbs(
  timeRange: 'day' | 'week' | 'month' | 'year' | null | undefined,
): SerperTbs | undefined {
  return timeRange ? SERPER_TBS_BY_RANGE[timeRange] : undefined;
}

/** Normalize Google `gl` into Serper's lowercase 2-letter country code. */
export function countryToSerperGl(country: string | undefined): string | undefined {
  return normalizeCountryCode(country)?.toLowerCase();
}

/** Normalize CSE `lr`/`hl`/profile language into Serper's `hl` parameter. */
export function languageToSerperHl(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const normalized = language.trim().toLowerCase().replace(/_/g, '-');
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/.test(normalized) ? normalized : undefined;
}

/** Build the Serper POST JSON payload, or null when pageno exceeds Serper's pagination range. */
export function buildSerperPayload(
  opts: Pick<SearchOptions, 'query' | 'pageno' | 'country' | 'language' | 'timeRange'> & { count?: number },
): SerperRequestBody | null {
  if (opts.pageno < 1 || opts.pageno > SERPER_MAX_PAGE) return null;
  const gl = countryToSerperGl(opts.country);
  const hl = languageToSerperHl(opts.language);
  const tbs = timeRangeToSerperTbs(opts.timeRange);
  return {
    q: opts.query,
    num: Math.min(SERPER_MAX_NUM, Math.max(1, opts.count ?? SERPER_DEFAULT_NUM)),
    page: opts.pageno,
    ...(gl ? { gl } : {}),
    ...(hl ? { hl } : {}),
    ...(tbs ? { tbs } : {}),
  };
}

function readSerperEnvelope(
  payload: unknown,
  arrayKey: 'organic' | 'images',
): { entries: unknown[]; corrections: string[] } {
  const obj = assertJsonObject(payload, 'Serper API');
  const suggestion = nonEmptyString(obj['didYouMean']) ?? nonEmptyString(obj['correctedQuery']);
  const corrections = suggestion !== undefined ? [suggestion] : [];
  const rawList = obj[arrayKey];
  if (rawList === undefined || rawList === null) return { entries: [], corrections };
  if (!Array.isArray(rawList)) {
    throw backendUnavailable(`Serper API returned JSON with a non-array '${arrayKey}' field.`);
  }
  return { entries: rawList, corrections };
}

/** Map a Serper `POST /search` JSON response into `SearxngResult[]`. */
export function mapSerperWebResults(payload: unknown): SerperPageResult {
  const { entries, corrections } = readSerperEnvelope(payload, 'organic');
  const results: SearxngResult[] = [];
  for (const item of entries) {
    if (item === null || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = nonEmptyString(rec['link']);
    if (url === undefined) continue;
    results.push(
      buildWebResult('serper', {
        url,
        title: cleanText(rec['title']),
        content: cleanText(rec['snippet']),
        publishedDate: nonEmptyString(rec['date']),
      }),
    );
  }
  return { results, corrections, moreAvailable: results.length > 0 };
}

/** Map a Serper `POST /images` JSON response into `SearxngResult[]`. */
export function mapSerperImageResults(payload: unknown): SerperPageResult {
  const { entries, corrections } = readSerperEnvelope(payload, 'images');
  const results: SearxngResult[] = [];
  for (const item of entries) {
    if (item === null || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = nonEmptyString(rec['link']);
    const imgSrc = nonEmptyString(rec['imageUrl']);
    if (url === undefined || imgSrc === undefined) continue;

    const title = cleanText(rec['title']);
    const thumbnailSrc = nonEmptyString(rec['thumbnailUrl']);
    const resolution = formatResolution(rec['imageWidth'], rec['imageHeight']);
    const thumbnailWidth = positiveInt(rec['thumbnailWidth']);
    const thumbnailHeight = positiveInt(rec['thumbnailHeight']);
    const source = nonEmptyString(rec['source']);

    results.push({
      url,
      img_src: imgSrc,
      ...(title !== undefined ? { title } : {}),
      ...(thumbnailSrc !== undefined ? { thumbnail_src: thumbnailSrc } : {}),
      ...(resolution !== undefined ? { resolution } : {}),
      ...(thumbnailWidth !== undefined ? { thumbnail_width: thumbnailWidth } : {}),
      ...(thumbnailHeight !== undefined ? { thumbnail_height: thumbnailHeight } : {}),
      ...(source !== undefined ? { source } : {}),
      category: 'images',
      engine: 'serper',
      engines: ['serper'],
    });
  }
  return { results, corrections, moreAvailable: results.length > 0 };
}

function formatSerperError(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    const message = nonEmptyString(parsed?.message);
    if (message !== undefined) return `Serper API returned HTTP ${status}: ${message}`;
  } catch {
    // Non-JSON error body falls back to status summary.
  }
  return `Serper API returned HTTP ${status}.`;
}

export class SerperClient extends ApiBackendClient {
  constructor(opts: SerperClientOptions) {
    super(opts, SERPER_BASE_URL, 'Serper API');
  }

  /** Fetch one page of web or image results from Serper.dev. */
  async searchPage(opts: SearchOptions): Promise<SerperPageResult> {
    const payload = buildSerperPayload(opts);
    if (payload === null) {
      return { results: [], corrections: [], moreAvailable: false };
    }

    const image = isImageSearch(opts);
    const parsed = await this.fetchJson({
      url: `${this.baseUrl}/${image ? 'images' : 'search'}`,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-API-KEY': this.apiKey,
      },
      body: JSON.stringify(payload),
      formatError: formatSerperError,
    });

    return image ? mapSerperImageResults(parsed) : mapSerperWebResults(parsed);
  }
}
