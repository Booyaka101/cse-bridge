/**
 * Parse and validate the Custom Search JSON API query parameters.
 *
 * The rules here mirror Google's documented limits, because a client that
 * survived against Google must keep seeing the same acceptance envelope:
 *   - num is 1..10; values above 10 CLAMP (Google errors, but clamping is
 *     strictly friendlier and keeps `start=1,11,21` loops walking correctly)
 *   - start is 1..91 (Google caps the result set at 100)
 *   - safe is off|active (plus the legacy medium|high aliases)
 *   - dateRestrict is [dwmy]N
 *   - siteSearchFilter is i|e
 */

import { invalidArgument } from './errors.ts';
import { parseFields } from './fields.ts';
import { operatorPattern, parseSitePattern } from './profiles.ts';

export const MAX_NUM = 10;
export const MAX_START = 91;

export type SafeLevel = 'off' | 'active' | 'high' | 'medium';

/**
 * Google's image-filter enums, verbatim from the cse.list reference. All four
 * filters are validated against Google's exact enums. `imgSize` and
 * `imgType=animated` are post-filtered deterministically against parsed
 * dimensions and formats; the remaining values are accepted for compatibility.
 */
export const IMG_SIZE_VALUES = ['huge', 'icon', 'large', 'medium', 'small', 'xlarge', 'xxlarge'] as const;
export const IMG_TYPE_VALUES = ['clipart', 'face', 'lineart', 'stock', 'photo', 'animated'] as const;
export const IMG_COLOR_TYPE_VALUES = ['color', 'gray', 'mono', 'trans'] as const;
export const IMG_DOMINANT_COLOR_VALUES = [
  'black', 'blue', 'brown', 'gray', 'green', 'orange',
  'pink', 'purple', 'red', 'teal', 'white', 'yellow',
] as const;

export type ImgSize = (typeof IMG_SIZE_VALUES)[number];
export type ImgType = (typeof IMG_TYPE_VALUES)[number];
export type ImgColorType = (typeof IMG_COLOR_TYPE_VALUES)[number];
export type ImgDominantColor = (typeof IMG_DOMINANT_COLOR_VALUES)[number];

export interface CseParams {
  key: string | undefined;
  cx: string;
  q: string;
  num: number;
  start: number;
  hl: string | undefined;
  lr: string | undefined;
  gl?: string | undefined;
  safe: SafeLevel;
  siteSearch: string | undefined;
  siteSearchFilter: 'i' | 'e' | undefined;
  dateRestrict: string | undefined;
  fileType: string | undefined;
  exactTerms: string | undefined;
  excludeTerms: string | undefined;
  orTerms?: string | undefined;
  hq?: string | undefined;
  sort: string | undefined;
  searchType: 'image' | undefined;
  imgSize: ImgSize | undefined;
  imgType: ImgType | undefined;
  imgColorType: ImgColorType | undefined;
  imgDominantColor: ImgDominantColor | undefined;
  fields?: string | undefined;
}

const SAFE_VALUES: readonly SafeLevel[] = ['off', 'active', 'high', 'medium'];

/** SearXNG's `safesearch` scale: 0 none, 1 moderate, 2 strict. */
export function safeToSearxng(safe: SafeLevel): 0 | 1 | 2 {
  switch (safe) {
    case 'off':
      return 0;
    case 'medium':
      return 1;
    case 'active':
    case 'high':
      return 2;
  }
}

/**
 * Google's `dateRestrict` ([dwmy]N) onto SearXNG's `time_range`.
 * SearXNG only offers day/week/month/year buckets, so N is rounded UP to the
 * smallest bucket that contains it — a superset, never a subset, of what the
 * caller asked for. `null` means "wider than a year: do not restrict".
 */
export function dateRestrictToTimeRange(dateRestrict: string): 'day' | 'week' | 'month' | 'year' | null {
  const m = /^([dwmy])(\d+)$/.exec(dateRestrict);
  if (!m) return null;
  const unit = m[1] as 'd' | 'w' | 'm' | 'y';
  const n = Number(m[2]);
  const days = unit === 'd' ? n : unit === 'w' ? n * 7 : unit === 'm' ? n * 30 : n * 365;
  if (days <= 1) return 'day';
  if (days <= 7) return 'week';
  if (days <= 31) return 'month';
  if (days <= 366) return 'year';
  return null;
}

/** Google's `lr` (`lang_de`) or `hl` (`de`) onto SearXNG's `language`. */
export function languageFor(lr: string | undefined, hl: string | undefined): string | undefined {
  if (lr) {
    const stripped = lr.startsWith('lang_') ? lr.slice('lang_'.length) : lr;
    if (stripped) return stripped;
  }
  return hl && hl.length > 0 ? hl : undefined;
}

function single(searchParams: URLSearchParams, name: string): string | undefined {
  const v = searchParams.get(name);
  if (v === null) return undefined;
  const trimmed = v.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function integer(searchParams: URLSearchParams, name: string, fallback: number): number {
  const raw = single(searchParams, name);
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw)) {
    throw invalidArgument(`Invalid value for parameter '${name}': ${raw}. Expected an integer.`, name);
  }
  return Number(raw);
}

/**
 * Parse a querystring into validated CSE params.
 * Throws an {@link ApiError} carrying Google's exact envelope on bad input.
 */
export function parseParams(searchParams: URLSearchParams): CseParams {
  const q = single(searchParams, 'q');
  if (q === undefined) {
    throw invalidArgument("Missing required parameter: 'q'.", 'q');
  }

  const cx = single(searchParams, 'cx');
  if (cx === undefined) {
    throw invalidArgument("Missing required parameter: 'cx'.", 'cx');
  }

  // num: clamp above the ceiling, reject below the floor.
  const rawNum = integer(searchParams, 'num', MAX_NUM);
  if (rawNum < 1) {
    throw invalidArgument(`Invalid value for parameter 'num': ${rawNum}. Expected a value between 1 and ${MAX_NUM}.`, 'num');
  }
  const num = Math.min(rawNum, MAX_NUM);

  // Semantic Kernel's Google connector asks for its first page as start=0.
  const requested = integer(searchParams, 'start', 1);
  const start = requested === 0 ? 1 : requested;
  if (start < 1 || start > MAX_START) {
    throw invalidArgument(
      `Invalid value for parameter 'start': ${start}. Expected a value between 1 and ${MAX_START}.`,
      'start',
    );
  }

  const rawSafe = single(searchParams, 'safe') ?? 'off';
  if (!SAFE_VALUES.includes(rawSafe as SafeLevel)) {
    throw invalidArgument(
      `Invalid value for parameter 'safe': ${rawSafe}. Expected one of: ${SAFE_VALUES.join(', ')}.`,
      'safe',
    );
  }
  const safe = rawSafe as SafeLevel;

  const dateRestrict = single(searchParams, 'dateRestrict');
  if (dateRestrict !== undefined && !/^[dwmy]\d+$/.test(dateRestrict)) {
    throw invalidArgument(
      `Invalid value for parameter 'dateRestrict': ${dateRestrict}. Expected d[number], w[number], m[number] or y[number].`,
      'dateRestrict',
    );
  }

  const rawFilter = single(searchParams, 'siteSearchFilter');
  if (rawFilter !== undefined && rawFilter !== 'i' && rawFilter !== 'e') {
    throw invalidArgument(
      `Invalid value for parameter 'siteSearchFilter': ${rawFilter}. Expected 'i' (include) or 'e' (exclude).`,
      'siteSearchFilter',
    );
  }
  // Results are checked against siteSearch, so one the bridge cannot read would silently match nothing.
  const siteSearch = single(searchParams, 'siteSearch');
  if (siteSearch !== undefined && parseSitePattern(operatorPattern(siteSearch)) === undefined) {
    throw invalidArgument(`Invalid value for parameter 'siteSearch': ${siteSearch}. Expected a site or URL prefix.`, 'siteSearch');
  }

  const sort = single(searchParams, 'sort');
  if (sort !== undefined && !/^[a-zA-Z0-9_.:,=\-]+$/.test(sort)) {
    throw invalidArgument(`Invalid value for parameter 'sort': ${sort}.`, 'sort');
  }

  // `image` is Google's only documented value; "If unspecified, results are
  // limited to webpages", so absence means a plain web search.
  const searchType = single(searchParams, 'searchType');
  if (searchType !== undefined && searchType !== 'image') {
    throw invalidArgument(`Invalid value for parameter 'searchType': ${searchType}. Expected 'image'.`, 'searchType');
  }

  const imgSize = enumParam(searchParams, 'imgSize', IMG_SIZE_VALUES);
  const imgType = enumParam(searchParams, 'imgType', IMG_TYPE_VALUES);
  const imgColorType = enumParam(searchParams, 'imgColorType', IMG_COLOR_TYPE_VALUES);
  const imgDominantColor = enumParam(searchParams, 'imgDominantColor', IMG_DOMINANT_COLOR_VALUES);

  const fields = single(searchParams, 'fields');
  if (fields !== undefined) {
    parseFields(fields);
  }

  return {
    key: single(searchParams, 'key'),
    cx,
    q,
    num,
    start,
    hl: single(searchParams, 'hl'),
    lr: single(searchParams, 'lr'),
    gl: single(searchParams, 'gl'),
    safe,
    siteSearch,
    siteSearchFilter: rawFilter as 'i' | 'e' | undefined,
    dateRestrict,
    fileType: single(searchParams, 'fileType'),
    exactTerms: single(searchParams, 'exactTerms'),
    excludeTerms: single(searchParams, 'excludeTerms'),
    orTerms: single(searchParams, 'orTerms'),
    hq: single(searchParams, 'hq'),
    sort,
    searchType,
    imgSize,
    imgType,
    imgColorType,
    imgDominantColor,
    fields,
  };
}

function enumParam<T extends string>(
  searchParams: URLSearchParams,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = single(searchParams, name);
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) {
    throw invalidArgument(`Invalid value for parameter '${name}': ${raw}. Expected one of: ${allowed.join(', ')}.`, name);
  }
  return raw as T;
}

/**
 * Most `site:` terms sent to the backend in one OR group. Engines differ in how
 * long a query they honour, and past a handful of ORs some quietly drop the
 * operator, so a longer list is enforced by the post-filter alone.
 */
export const MAX_SITE_OPERATORS = 8;

/** Where a request may return results from, and how that reaches the backend. */
export interface SiteScope {
  /** `site:` terms for the backend query, already joined into one clause each. */
  operators: string[];
  /** Every result must match one of these (empty: no restriction)... */
  sites: string[];
  /** ...and one of these too: a client `siteSearch` narrowing the cx. */
  narrow: string[];
  /** ...and none of these. */
  exclude: string[];
  /** The profile's list was too long to send, so only the post-filter enforces it. */
  filterOnly: boolean;
}

function siteOperand(raw: string): string {
  return parseSitePattern(raw)?.operand ?? raw;
}

function orGroup(sites: readonly string[]): string {
  const terms = [...new Set(sites.map((s) => `site:${siteOperand(s)}`))];
  return terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`;
}

/**
 * Combine a profile's site list with the client's `siteSearch`. The client can
 * only narrow the cx, never widen it: an include becomes the one backend
 * `site:` term but results must still pass the profile, and an exclude is
 * added on top of the profile's includes rather than replacing them.
 * `siteSearch` keeps the `site:` operator's meaning, so a path covers
 * everything under it.
 */
export function siteScope(
  params: Pick<CseParams, 'siteSearch' | 'siteSearchFilter'>,
  profileSites: readonly string[],
  profileExclude: readonly string[] = [],
): SiteScope {
  const sites = [...profileSites];
  const exclude = [...profileExclude];
  const narrow: string[] = [];
  const operators: string[] = [];
  const fits = sites.length <= MAX_SITE_OPERATORS;
  const client = params.siteSearch === undefined ? undefined : operatorPattern(params.siteSearch);

  if (client !== undefined && params.siteSearchFilter !== 'e') {
    narrow.push(client);
    operators.push(`site:${siteOperand(client)}`);
    return { operators, sites, narrow, exclude, filterOnly: false };
  }
  if (sites.length > 0 && fits) operators.push(orGroup(sites));
  if (client !== undefined) {
    exclude.push(client);
    operators.push(`-site:${siteOperand(client)}`);
  }
  return { operators, sites, narrow, exclude, filterOnly: !fits };
}

/**
 * Fold the operator-ish CSE params (siteSearch, fileType, exactTerms,
 * excludeTerms) plus the profile's site list into a single SearXNG query
 * string, since SearXNG has no dedicated parameters for them. `profileSites`
 * also takes the single string 1.2 callers passed.
 */
export function buildQueryString(params: CseParams, profileSites: string | readonly string[] | undefined): string {
  const sites = profileSites === undefined ? [] : typeof profileSites === 'string' ? [profileSites] : profileSites;
  const parts: string[] = [params.q];

  if (params.hq) parts.push(params.hq);
  if (params.orTerms) {
    const terms = params.orTerms.match(/"[^"]*"|\S+/g) ?? [];
    if (terms.length === 1) parts.push(terms[0]!);
    else if (terms.length > 1) parts.push(`(${terms.join(' OR ')})`);
  }

  parts.push(...siteScope(params, sites).operators);

  if (params.fileType) {
    parts.push(`filetype:${params.fileType}`);
  } else if (params.searchType === 'image' && params.imgType === 'animated' && !/\bfiletype:gif\b/i.test(params.q)) {
    parts.push('filetype:gif');
  }
  if (params.exactTerms) parts.push(`"${params.exactTerms.replace(/"/g, '')}"`);
  if (params.excludeTerms) {
    for (const term of params.excludeTerms.split(/\s+/).filter(Boolean)) {
      parts.push(`-${term}`);
    }
  }

  return parts.join(' ');
}

/**
 * Which SearXNG page holds the result at 1-based index `start`.
 * SearXNG pages are backend-sized (typically ~10-30 merged results), so we ask
 * for the page that contains `start` and slice locally — see fetchWindow().
 */
export function pageForStart(start: number, pageSize: number): number {
  return Math.floor((start - 1) / pageSize) + 1;
}
