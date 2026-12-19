/**
 * SearXNG backend client with multi-URL failover, cooldown tracking,
 * `unresponsive_engines` blackout detection, and optional Brave/Serper fallback.
 *
 * The JSON payload SearXNG emits is defined by `get_json_response` in
 * searx/webutils.py and is exactly:
 *
 *   {query, results, answers, corrections, infoboxes, suggestions,
 *    unresponsive_engines}
 *
 * Note what is NOT there: any total/estimated result count. Anything a bridge
 * reports as `totalResults` is therefore synthesized, and the honest synthesis
 * is a lower bound (see map.ts). Reading a `number_of_results` key off this
 * payload yields `undefined` and, with a naive fallback, a fabricated number.
 */

import { trim } from './cache.ts';
import type { SearchBackend, SearchFallback } from './config.ts';
import { ApiError, backendUnavailable, rateLimited } from './errors.ts';
import { fetchBackendText, stripUrlCredentials, trimTrailingSlashes, USER_AGENT } from './http.ts';
import { canOverlap, matchUrl } from './profiles.ts';

export { USER_AGENT };

export interface SearxngResult {
  url: string;
  title?: string;
  content?: string;
  engine?: string;
  engines?: string[];
  publishedDate?: string | null;
  score?: number;
  category?: string;
  /** Image results only (categories=images) — see docs/dev/result_types/main/image. */
  img_src?: string;
  thumbnail_src?: string;
  thumbnail_width?: number;
  thumbnail_height?: number;
  /** e.g. `"1920 x 1080"`. */
  resolution?: string;
  /** e.g. `"jpg"`, `"png"`. */
  img_format?: string;
  /** Human-readable, e.g. `"412 KB"`, `"1MB"`. */
  filesize?: string;
  source?: string;
  [key: string]: unknown;
}

export interface SearxngResponse {
  query: string;
  results: SearxngResult[];
  answers: unknown[];
  corrections: unknown[];
  infoboxes: unknown[];
  suggestions: unknown[];
  unresponsive_engines: unknown[];
}

export type DegradedEngine = [engine: string, reason: string];

export interface SearchOptions {
  query: string;
  pageno: number;
  language?: string | undefined;
  country?: string | undefined;
  safesearch: 0 | 1 | 2;
  timeRange?: 'day' | 'week' | 'month' | 'year' | null | undefined;
  engines?: string[];
  categories?: string[];
  searchType?: 'image' | undefined;
  /**
   * Post-filter: a result is kept only if its page URL is in `sites`, in
   * `narrow`, and not in `exclude` (see matchUrl). Empty lists do not restrict.
   * Never sent to SearXNG, which cannot be trusted to honour `site:`.
   */
  sites?: string[];
  narrow?: string[];
  exclude?: string[];
}

export interface FallbackSearchBackend {
  searchPage(opts: SearchOptions): Promise<{
    results: SearxngResult[];
    corrections?: unknown[];
    moreAvailable?: boolean;
  }>;
}

export interface SearxngClientOptions {
  /** Single primary URL (kept for compatibility). */
  baseUrl?: string;
  /** Ordered pool of SearXNG base URLs for failover. */
  baseUrls?: string[];
  timeoutMs: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Hard ceiling on backend pages fetched per bridge request. */
  maxPages?: number;
  /** Lifetime of a cached result set, ms. 0 disables the cache. */
  cacheTtlMs?: number;
  /** Maximum number of distinct queries held in the cache. */
  cacheMax?: number;
  /** How long a failing/degraded SearXNG URL stays in cooldown, ms. 0 disables cooldown. */
  cooldownMs?: number;
  /** Clock hook for deterministic cooldown tests. */
  nowFn?: () => number;
  /** Primary backend mode ('searxng' | 'brave' | 'serper'). */
  searchBackend?: SearchBackend;
  /** Optional fallback mode ('none' | 'brave' | 'serper'). */
  searchFallback?: SearchFallback;
  /** Optional Brave Search client when Brave is primary or fallback. */
  braveClient?: FallbackSearchBackend;
  /** Optional Serper.dev client when Serper is primary or fallback. */
  serperClient?: FallbackSearchBackend;
}

/** Highest number of SearXNG pages we will walk to satisfy one CSE request. */
export const DEFAULT_MAX_PAGES = 12;
export const DEFAULT_CACHE_TTL_MS = 300_000;
export const DEFAULT_CACHE_MAX = 256;
export const DEFAULT_COOLDOWN_MS = 30_000;

export const DEGRADED_ENGINES_HEADER = 'x-cse-bridge-degraded-engines';
export const BACKEND_HEADER = 'x-cse-bridge-backend';

/**
 * One query's accumulated, de-duplicated result list.
 *
 * This is what makes `start=1`, `start=11` and `start=21` return DISJOINT
 * links against a live instance. SearXNG merges several engines per request
 * and their latencies vary, so two identical queries seconds apart come back
 * in a different order — page 2 then re-serves links page 1 already showed.
 * Google resolves a query to a stable result set and pages within it; so do we,
 * for as long as the cache entry lives.
 */
interface ResultSet {
  results: SearxngResult[];
  seen: Set<string>;
  /** Results the post-filter dropped, so a page of nothing but those still counts as new. */
  dropped: Set<string>;
  /** Per engine, how many of `dropped` it returned. */
  droppedBy: Map<string, number>;
  corrections: unknown[];
  /** Highest backend page already merged in. */
  pagesFetched: number;
  /** Separate page counter when a BYOK backend (Brave or Serper) served pages for this result set. */
  byokPagesFetched: number;
  /** Pin follow-up pagination to the winning SearXNG URL while it stays healthy. */
  searxngUrl: string | undefined;
  /** Which backend kind currently backs this result set. */
  backendKind: SearchBackend;
  /** Human/diagnostic label of the winning backend. */
  backendLabel: string;
  failedOver: boolean;
  degradedEngines: DegradedEngine[];
  /** The backend stopped producing anything new. */
  exhausted: boolean;
  expiresAt: number;
}

/** Normalize SearXNG `unresponsive_engines` tuples into `[engine, reason]` pairs. */
export function parseUnresponsiveEngines(raw: unknown): DegradedEngine[] {
  if (!Array.isArray(raw)) return [];
  const out: DegradedEngine[] = [];
  for (const entry of raw) {
    if (Array.isArray(entry)) {
      const engine = typeof entry[0] === 'string' ? entry[0].trim() : '';
      if (engine.length === 0) continue;
      const reason = typeof entry[1] === 'string' && entry[1].trim().length > 0 ? entry[1].trim() : 'unresponsive';
      out.push([engine, reason]);
    } else if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push([entry.trim(), 'unresponsive']);
    }
  }
  return out;
}

/** Deduplicate and format degraded engines cleanly for HTTP headers and error messages. */
export function formatDegradedEngines(engines: readonly DegradedEngine[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const [engine, reason] of engines) {
    const cleanEngine = engine.replace(/[\r\n]+/g, ' ').trim();
    const cleanReason = reason.replace(/[\r\n]+/g, ' ').trim();
    const item = `${cleanEngine}: ${cleanReason}`;
    if (seen.has(item)) continue;
    seen.add(item);
    parts.push(item);
  }
  return parts.join('; ');
}

/** ASCII-safe, length-bounded header value for `x-cse-bridge-degraded-engines`. */
export function formatDegradedHeader(engines: readonly DegradedEngine[], maxLen = 512): string {
  const clean = formatDegradedEngines(engines)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return maxLen <= 3 ? clean.slice(0, maxLen) : `${clean.slice(0, maxLen - 3)}...`;
}

function isRateLimitReason(reason: string): boolean {
  return /suspended|too many requests|rate.?limit|\b429\b|captcha/i.test(reason);
}

function mergeDegraded(target: DegradedEngine[], incoming: readonly DegradedEngine[]): void {
  const seen = new Set(target.map(([e, r]) => `${e}\0${r}`));
  for (const [engine, reason] of incoming) {
    const key = `${engine}\0${reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      target.push([engine, reason]);
    }
  }
}

export function buildSearchUrl(baseUrl: string, opts: SearchOptions): string {
  const url = new URL(`${baseUrl}/search`);
  url.searchParams.set('q', opts.query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('pageno', String(opts.pageno));
  url.searchParams.set('safesearch', String(opts.safesearch));
  if (opts.language) url.searchParams.set('language', opts.language);
  if (opts.timeRange) url.searchParams.set('time_range', opts.timeRange);
  if (opts.engines && opts.engines.length > 0) url.searchParams.set('engines', opts.engines.join(','));
  if (opts.categories && opts.categories.length > 0) url.searchParams.set('categories', opts.categories.join(','));
  return url.toString();
}

class DegradedBackendError extends Error {
  readonly apiError: ApiError;
  readonly degradedEngines: DegradedEngine[];

  constructor(apiError: ApiError, degradedEngines: DegradedEngine[]) {
    super(apiError.detail);
    this.apiError = apiError;
    this.degradedEngines = degradedEngines;
  }
}

function combineFailures(errors: ApiError[], degradedEngines: DegradedEngine[]): ApiError {
  const headers: Record<string, string> = {};
  if (degradedEngines.length > 0) {
    headers[DEGRADED_ENGINES_HEADER] = formatDegradedHeader(degradedEngines);
  }
  if (errors.length === 1) {
    const only = errors[0]!;
    if (Object.keys(headers).length === 0) return only;
    return only.code === 429
      ? rateLimited(only.detail, { ...only.headers, ...headers })
      : backendUnavailable(only.detail, { ...only.headers, ...headers });
  }
  const detail = errors.map((e) => e.detail).join(' | ');
  const anyRateLimited = errors.some((e) => e.code === 429);
  const hasHeaders = Object.keys(headers).length > 0 ? headers : undefined;
  return anyRateLimited ? rateLimited(detail, hasHeaders) : backendUnavailable(detail, hasHeaders);
}

export class SearxngClient {
  readonly baseUrl: string;
  readonly baseUrls: string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly maxPages: number;
  private readonly cacheTtlMs: number;
  private readonly cacheMax: number;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private readonly searchBackend: SearchBackend;
  private readonly searchFallback: SearchFallback;
  private readonly braveClient: FallbackSearchBackend | undefined;
  private readonly serperClient: FallbackSearchBackend | undefined;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly cache = new Map<string, ResultSet>();
  /** Per-query serialization of backend walks, keyed like the cache. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(opts: SearxngClientOptions) {
    const rawPool = opts.baseUrls && opts.baseUrls.length > 0 ? opts.baseUrls : opts.baseUrl ? [opts.baseUrl] : [];
    const normalized = [...new Set(rawPool.map((u) => trimTrailingSlashes(u)).filter((u) => u.length > 0))];
    if (normalized.length === 0) {
      throw new Error('SearxngClient requires at least one baseUrl or baseUrls entry.');
    }
    this.baseUrls = normalized;
    this.baseUrl = normalized[0]!;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.cacheMax = opts.cacheMax ?? DEFAULT_CACHE_MAX;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.nowFn = opts.nowFn ?? Date.now;
    this.searchBackend = opts.searchBackend ?? 'searxng';
    this.searchFallback = opts.searchFallback ?? 'none';
    this.braveClient = opts.braveClient;
    this.serperClient = opts.serperClient;
  }

  /** Return URLs that are currently healthy (not in cooldown), in configured order. */
  private healthyUrls(now: number): string[] {
    return this.baseUrls.filter((u) => (this.cooldownUntil.get(u) ?? 0) <= now);
  }

  /** Return URLs ordered for a search attempt: healthy first; cooled only when no fallback exists. */
  private candidateUrls(now: number, hasFallback: boolean): string[] {
    const healthy = this.healthyUrls(now);
    if (healthy.length > 0) return healthy;
    if (hasFallback) return [];
    // All SearXNG backends are in cooldown and there is no Brave fallback:
    // probe earliest-expiring URLs first so recovery works immediately.
    return [...this.baseUrls].sort((a, b) => (this.cooldownUntil.get(a) ?? 0) - (this.cooldownUntil.get(b) ?? 0));
  }

  private markDegraded(baseUrl: string): void {
    if (this.cooldownMs > 0) {
      this.cooldownUntil.set(baseUrl, this.nowFn() + this.cooldownMs);
    }
  }

  private markHealthy(baseUrl: string): void {
    this.cooldownUntil.delete(baseUrl);
  }

  /** True while `baseUrl` is in cooldown due to an earlier failure or blackout. */
  isInCooldown(baseUrl: string): boolean {
    const clean = trimTrailingSlashes(baseUrl);
    return (this.cooldownUntil.get(clean) ?? 0) > this.nowFn();
  }

  /**
   * Cheap liveness probe: is at least one configured SearXNG instance answering?
   *
   * Deliberately not a search — /healthz is polled every 30s by the container
   * healthcheck, and firing a real query at the upstream engines that often
   * would get the instance rate-limited for no diagnostic gain. Use
   * `/healthz?deep=1` when you want to prove JSON output is actually enabled.
   */
  async ping(): Promise<string> {
    const errors: ApiError[] = [];
    for (const baseUrl of this.baseUrls) {
      const displayUrl = stripUrlCredentials(baseUrl);
      try {
        const res = await fetchBackendText({
          fetchImpl: this.fetchImpl,
          url: `${baseUrl}/`,
          headers: {},
          timeoutMs: Math.min(this.timeoutMs, 5000),
          label: `SearXNG at ${displayUrl}`,
        });
        if (res.status >= 500) {
          throw backendUnavailable(`SearXNG at ${displayUrl} returned HTTP ${res.status}.`);
        }
        return displayUrl;
      } catch (err) {
        errors.push(err instanceof ApiError ? err : backendUnavailable(`SearXNG at ${displayUrl} is unreachable.`));
      }
    }
    throw combineFailures(errors, []);
  }

  /** Fetch one page from one specific SearXNG URL. */
  private async fetchOnePage(
    baseUrl: string,
    opts: SearchOptions,
  ): Promise<{ response: SearxngResponse; degradedEngines: DegradedEngine[] }> {
    const displayUrl = stripUrlCredentials(baseUrl);
    const url = buildSearchUrl(baseUrl, opts);
    const res = await fetchBackendText({
      fetchImpl: this.fetchImpl,
      url,
      headers: { Accept: 'application/json' },
      timeoutMs: this.timeoutMs,
      label: `SearXNG at ${displayUrl}`,
    });

    if (res.status === 429) {
      throw rateLimited(`SearXNG at ${displayUrl} is rate limiting this client (HTTP 429).`);
    }
    if (res.status === 403) {
      throw backendUnavailable(
        `SearXNG at ${displayUrl} refused the request (HTTP 403). Its limiter or botdetection is likely blocking this client.`,
      );
    }
    if (!res.ok) {
      throw backendUnavailable(`SearXNG at ${displayUrl} returned HTTP ${res.status}.`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      // The overwhelmingly common cause: `json` is missing from `search.formats`
      // in settings.yml, so SearXNG serves the HTML results page instead.
      const looksLikeHtml = /^\s*<(?:!doctype|html)/i.test(res.body);
      throw backendUnavailable(
        looksLikeHtml
          ? `SearXNG at ${displayUrl} returned HTML, not JSON. Enable it in settings.yml:\n  search:\n    formats:\n      - html\n      - json`
          : `SearXNG at ${displayUrl} returned a body that is not JSON.`,
      );
    }

    if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as SearxngResponse).results)) {
      throw backendUnavailable(`SearXNG at ${displayUrl} returned JSON without a 'results' array.`);
    }

    const response = parsed as SearxngResponse;
    const degradedEngines = parseUnresponsiveEngines(response.unresponsive_engines);
    const hasUsableResult = response.results.some((r) => typeof r?.url === 'string' && r.url.trim().length > 0);

    // Page 1 returning no usable results with unresponsive_engines indicates a CAPTCHA /
    // rate-limit blackout rather than a genuine empty query result.
    if (opts.pageno === 1 && !hasUsableResult && degradedEngines.length > 0) {
      const formatted = formatDegradedEngines(degradedEngines);
      const isRate = degradedEngines.some(([, reason]) => isRateLimitReason(reason));
      const detail = `SearXNG at ${displayUrl} returned no results; ${isRate ? 'suspended/blocked' : 'unresponsive'} engines: ${formatted}.`;
      const headers = { [DEGRADED_ENGINES_HEADER]: formatDegradedHeader(degradedEngines) };
      const apiError = isRate ? rateLimited(detail, headers) : backendUnavailable(detail, headers);
      throw new DegradedBackendError(apiError, degradedEngines);
    }

    return { response, degradedEngines };
  }

  /** Fetch one SearXNG page with ordered failover across healthy/cooled pool URLs. */
  private async searchSearxngPool(
    opts: SearchOptions,
    hasFallback: boolean,
    observedDegraded: DegradedEngine[] = [],
    preferredUrl?: string,
  ): Promise<{
    response: SearxngResponse;
    backendUrl: string;
    degradedEngines: DegradedEngine[];
    failedOver: boolean;
  }> {
    let candidates = this.candidateUrls(this.nowFn(), hasFallback);
    if (candidates.length === 0) {
      throw backendUnavailable('All configured SearXNG instances are in cooldown.');
    }
    if (preferredUrl !== undefined && candidates.includes(preferredUrl)) {
      candidates = [preferredUrl, ...candidates.filter((u) => u !== preferredUrl)];
    }

    const errors: ApiError[] = [];
    const degradedEngines: DegradedEngine[] = [];

    for (const baseUrl of candidates) {
      const displayUrl = stripUrlCredentials(baseUrl);
      try {
        const { response, degradedEngines: pageDegraded } = await this.fetchOnePage(baseUrl, opts);
        this.markHealthy(baseUrl);
        mergeDegraded(degradedEngines, pageDegraded);
        mergeDegraded(observedDegraded, pageDegraded);
        const failedOver = errors.length > 0 || baseUrl !== this.baseUrls[0];
        return { response, backendUrl: baseUrl, degradedEngines, failedOver };
      } catch (err) {
        this.markDegraded(baseUrl);
        if (err instanceof DegradedBackendError) {
          errors.push(err.apiError);
          mergeDegraded(degradedEngines, err.degradedEngines);
          mergeDegraded(observedDegraded, err.degradedEngines);
        } else if (err instanceof ApiError) {
          errors.push(err);
        } else {
          errors.push(backendUnavailable(`SearXNG at ${displayUrl} failed: ${(err as Error).message}`));
        }
      }
    }

    throw combineFailures(errors, degradedEngines);
  }

  /** Fetch one page from the active backend in `set`, failing over to a configured BYOK backend if needed. */
  private async fetchNextPage(
    set: ResultSet,
    opts: Omit<SearchOptions, 'pageno'>,
    byokClients: Partial<Record<'brave' | 'serper', FallbackSearchBackend>>,
    fallbackKind: 'brave' | 'serper' | undefined,
  ): Promise<{ results: SearxngResult[]; corrections: unknown[]; moreAvailable: boolean }> {
    const fetchByok = async (
      kind: 'brave' | 'serper',
      markFailover: boolean,
    ): Promise<{ results: SearxngResult[]; corrections: unknown[]; moreAvailable: boolean }> => {
      const client = byokClients[kind];
      if (client === undefined) {
        const keyName = kind === 'brave' ? 'BRAVE_API_KEY' : 'SERPER_API_KEY';
        throw backendUnavailable(`SEARCH_BACKEND=${kind} requires ${keyName} to be configured.`);
      }
      const nextPage = set.byokPagesFetched + 1;
      const res = await client.searchPage({ ...opts, pageno: nextPage });
      set.backendKind = kind;
      set.backendLabel = kind;
      if (markFailover) set.failedOver = true;
      set.byokPagesFetched = nextPage;
      set.pagesFetched += 1;
      return {
        results: res.results,
        corrections: res.corrections ?? [],
        moreAvailable: res.moreAvailable ?? true,
      };
    };

    if (set.backendKind !== 'searxng') {
      return fetchByok(set.backendKind, false);
    }

    const hasFallback = fallbackKind !== undefined && byokClients[fallbackKind] !== undefined;
    const page = set.pagesFetched + 1;
    if (this.candidateUrls(this.nowFn(), hasFallback).length === 0 && hasFallback && fallbackKind !== undefined) {
      return fetchByok(fallbackKind, true);
    }

    try {
      const res = await this.searchSearxngPool(
        { ...opts, pageno: page },
        hasFallback,
        set.degradedEngines,
        set.searxngUrl,
      );
      set.pagesFetched = page;
      set.searxngUrl = res.backendUrl;
      set.backendLabel = `searxng (${stripUrlCredentials(res.backendUrl)})`;
      if (res.failedOver) set.failedOver = true;
      return {
        results: res.response.results,
        corrections: res.response.corrections ?? [],
        moreAvailable: true,
      };
    } catch (searxngErr) {
      const apiErr = searxngErr instanceof ApiError ? searxngErr : backendUnavailable(String(searxngErr));
      if (!hasFallback || fallbackKind === undefined) {
        if (set.degradedEngines.length > 0) {
          const headers = { ...apiErr.headers, [DEGRADED_ENGINES_HEADER]: formatDegradedHeader(set.degradedEngines) };
          throw apiErr.code === 429 ? rateLimited(apiErr.detail, headers) : backendUnavailable(apiErr.detail, headers);
        }
        throw apiErr;
      }
      try {
        return await fetchByok(fallbackKind, true);
      } catch (byokErr) {
        const bErr = byokErr instanceof ApiError ? byokErr : backendUnavailable(String(byokErr));
        throw combineFailures([apiErr, bErr], set.degradedEngines);
      }
    }
  }

  /** Fetch exactly one SearXNG page (failing over across `baseUrls`). Throws ApiError on any failure. */
  async searchPage(opts: SearchOptions): Promise<SearxngResponse> {
    const { response } = await this.searchSearxngPool(opts, false);
    return response;
  }

  /**
   * Collect a stable, de-duplicated result list long enough to cover the
   * 1-based window [start, start+num-1].
   *
   * We always walk from page 1. That costs extra backend calls for deep
   * pages, but it is the only way `start=1`, `start=11` and `start=21` return
   * DISJOINT link sets: SearXNG merges several engines per page, so its page
   * boundaries do not line up with Google's 10-per-page windows, and paging
   * straight through would both overlap and skip.
   */
  async fetchWindow(
    opts: Omit<SearchOptions, 'pageno'>,
    start: number,
    num: number,
    overrides?: {
      searchBackend?: SearchBackend;
      searchFallback?: SearchFallback;
      braveClient?: FallbackSearchBackend;
      serperClient?: FallbackSearchBackend;
    },
  ): Promise<{
    results: SearxngResult[];
    window: SearxngResult[];
    hasMore: boolean;
    pagesFetched: number;
    cached: boolean;
    /** Distinct backend results the site post-filter has dropped for this query so far. */
    dropped: number;
    /** The same results by the engine that returned them, most first. */
    droppedBy: [engine: string, count: number][];
    corrections: unknown[];
    backend: string;
    failedOver: boolean;
    degradedEngines: DegradedEngine[];
  }> {
    const needed = start - 1 + num;
    const activeBackend = overrides?.searchBackend ?? this.searchBackend;
    const activeFallback = overrides?.searchFallback ?? this.searchFallback;
    const byokClients: Partial<Record<'brave' | 'serper', FallbackSearchBackend>> = {
      brave: overrides?.braveClient ?? this.braveClient,
      serper: overrides?.serperClient ?? this.serperClient,
    };
    const fallbackKind = activeBackend === 'searxng' && activeFallback !== 'none' ? activeFallback : undefined;
    const key = cacheKey(opts, activeBackend);
    let pagesFetchedNow = 0;

    // Serialize the backend walk per query. Without this, a client firing
    // start=1/11/21 concurrently on a cold cache would have three requests each
    // build their own competing result set, and the pages could overlap again.
    const prior = this.chains.get(key);
    const run = async (): Promise<ResultSet> => {
      const now = this.nowFn();
      let set = this.cacheTtlMs > 0 ? this.cache.get(key) : undefined;
      if (set !== undefined && set.expiresAt <= now) {
        this.cache.delete(key);
        set = undefined;
      }
      if (set === undefined) {
        set = {
          results: [],
          seen: new Set(),
          dropped: new Set(),
          droppedBy: new Map(),
          corrections: [],
          pagesFetched: 0,
          byokPagesFetched: 0,
          searxngUrl: undefined,
          backendKind: activeBackend,
          backendLabel: activeBackend === 'searxng' ? `searxng (${stripUrlCredentials(this.baseUrl)})` : activeBackend,
          failedOver: false,
          degradedEngines: [],
          exhausted: false,
          expiresAt: now + this.cacheTtlMs,
        };
      }

      if (!canOverlap(opts.narrow ?? [], opts.sites ?? [])) set.exhausted = true;

      // Resume from wherever the cached set stopped; fetch only what is missing.
      while (!set.exhausted && set.results.length <= needed && set.pagesFetched < this.maxPages) {
        const next = await this.fetchNextPage(set, opts, byokClients, fallbackKind);
        pagesFetchedNow++;
        if (set.corrections.length === 0 && next.corrections.length > 0) {
          set.corrections = next.corrections;
        }
        let fresh = 0;
        for (const r of next.results) {
          if (typeof r?.url !== 'string' || r.url.length === 0) continue;
          const norm = dedupeKey(r);
          // Filter before de-duplicating: an off-list copy of an image must not
          // shadow an on-list one that shares its img_src.
          if (!inScope(r.url, opts)) {
            if (!set.dropped.has(norm) && !set.seen.has(norm)) fresh++;
            if (!set.dropped.has(norm)) {
              for (const e of r.engines ?? (r.engine ? [r.engine] : [])) set.droppedBy.set(e, (set.droppedBy.get(e) ?? 0) + 1);
            }
            set.dropped.add(norm);
            continue;
          }
          if (set.seen.has(norm)) continue;
          set.seen.add(norm);
          set.results.push(r);
          fresh++;
        }
        // Nothing new on this page (kept or dropped), or backend signalled no more pages.
        if (fresh === 0 || !next.moreAvailable) {
          set.exhausted = true;
          break;
        }
      }

      if (this.cacheTtlMs > 0) {
        this.cache.set(key, set);
        trim(this.cache, now, this.cacheMax);
      }
      return set;
    };

    // A failed predecessor must not fail us; we simply run once it settles.
    const mine = prior === undefined ? run() : prior.then(run, run);
    const settled = mine.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, settled);
    let set: ResultSet;
    try {
      set = await mine;
    } finally {
      // Only the tail of the chain clears it, so the map cannot grow unbounded
      // while still letting a queued follower run after us.
      if (this.chains.get(key) === settled) this.chains.delete(key);
    }

    const window = set.results.slice(start - 1, start - 1 + num);
    // Strictly more results than the window ends at => a next page really exists.
    const hasMore = set.results.length > start - 1 + window.length;
    return {
      results: set.results,
      window,
      hasMore,
      pagesFetched: pagesFetchedNow,
      cached: pagesFetchedNow === 0,
      dropped: set.dropped.size,
      droppedBy: [...set.droppedBy].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      corrections: set.corrections,
      backend: set.backendLabel,
      failedOver: set.failedOver,
      degradedEngines: set.degradedEngines,
    };
  }

  /** Number of cached result sets. Surfaced on /healthz. */
  get cacheSize(): number {
    return this.cache.size;
  }
}

function inScope(url: string, opts: Omit<SearchOptions, 'pageno'>): boolean {
  return matchUrl(url, opts.sites ?? [], opts.exclude ?? []) && matchUrl(url, opts.narrow ?? [], []);
}

/**
 * Cache identity of a query. Every field that changes what the result set
 * holds must be in here, or two different searches would share one. That
 * includes the site lists: past MAX_SITE_OPERATORS two profiles send the same
 * query string and differ only in what the post-filter keeps.
 */
export function cacheKey(opts: Omit<SearchOptions, 'pageno'>, backend: SearchBackend = 'searxng'): string {
  const sorted = (list: string[] | undefined): string[] => [...(list ?? [])].sort();
  return JSON.stringify([
    backend,
    opts.query,
    opts.language ?? '',
    opts.country ?? '',
    opts.safesearch,
    opts.timeRange ?? '',
    opts.searchType ?? '',
    (opts.engines ?? []).join(','),
    (opts.categories ?? []).join(','),
    sorted(opts.sites),
    sorted(opts.narrow),
    sorted(opts.exclude),
  ]);
}

/**
 * What makes a result "the same result" for de-duplication.
 *
 * For image results `url` is the PAGE the image sits on, not the image — ten
 * distinct images from one gallery all share it, and deduping on `url` would
 * collapse them to one. The image itself is `img_src`, so that wins whenever
 * it is present; web results fall back to `url` as before.
 */
export function dedupeKey(r: SearxngResult): string {
  const imgSrc = typeof r.img_src === 'string' && r.img_src.trim().length > 0 ? r.img_src.trim() : undefined;
  return normalizeUrl(imgSrc ?? r.url);
}

/** Dedupe key: ignore trailing slash and the fragment, keep everything else. */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    if (u.pathname !== '/' && u.pathname.endsWith('/')) u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString();
  } catch {
    return raw;
  }
}
