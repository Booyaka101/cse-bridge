/**
 * HTTP surface: GET /customsearch/v1 (also as /customsearch/v1/siterestrict) and GET /healthz.
 *
 * Everything that leaves this module is either a `customsearch#search` body or
 * a Google API error envelope, because clients parse both and nothing else.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ApiError, invalidApiKey, missingApiKey, notFound } from './errors.ts';
import { fieldsNeedsPagemap, parseFields, projectFields } from './fields.ts';
import { buildQueryString, dateRestrictToTimeRange, languageFor, parseParams, safeToSearxng, siteScope } from './params.ts';
import { applySort, filterImageResults, IMG_FILTERED_HEADER, mapResponse, type CseSearchResponse } from './map.ts';
import { BraveClient } from './brave.ts';
import { SerperClient } from './serper.ts';
import {
  BACKEND_HEADER,
  DEGRADED_ENGINES_HEADER,
  SearxngClient,
  formatDegradedHeader,
  type FallbackSearchBackend,
} from './searxng.ts';
import { PagemapClient } from './pagemap.ts';
import { builtinProfiles, loadProfiles, type ProfileSet } from './profiles.ts';
import { loadConfig, type Config } from './config.ts';

export const SEARCH_PATH = '/customsearch/v1';
/** Google's cse.siterestrict.list, shut down in January 2025. It took the same parameters and returned the same body. */
export const SITE_RESTRICT_PATH = '/customsearch/v1/siterestrict';
export const HEALTH_PATH = '/healthz';
/** Set to `filter-only` when a cx's site list was too long to send as `site:` operators. */
export const SITE_MODE_HEADER = 'x-cse-bridge-site-mode';
/** On a site-restricted request, how many distinct backend results were off-list and dropped. */
export const OFF_LIST_HEADER = 'x-cse-bridge-off-list';
/**
 * The same drops by engine, `bing=9, qwant=1`, to spot an engine ignoring `site:`. A result
 * several engines returned counts for each of them, so the numbers can add up to more.
 */
export const OFF_LIST_ENGINES_HEADER = 'x-cse-bridge-off-list-engines';
export { BACKEND_HEADER, DEGRADED_ENGINES_HEADER, IMG_FILTERED_HEADER };

export interface BridgeOptions {
  config: Config;
  profiles?: ProfileSet;
  client?: SearxngClient;
  brave?: BraveClient;
  serper?: SerperClient;
  pagemap?: PagemapClient;
  /** Set false to silence request logging (tests). */
  log?: boolean;
}

export interface Bridge {
  server: Server;
  config: Config;
  profiles: ProfileSet;
  listen(): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'private',
    'X-Powered-By': 'cse-bridge',
    ...headers,
  });
  res.end(payload);
}

function sendError(res: ServerResponse, err: ApiError): void {
  sendJson(res, err.code, err.toEnvelope(), err.headers);
}

/** Anything thrown anywhere becomes a Google envelope, never a stack trace. */
function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ApiError({
    code: 500,
    message: 'Internal error encountered.',
    detail: message,
    status: 'INTERNAL',
    reason: 'backendError',
  });
}

function checkKey(config: Config, key: string | undefined): void {
  if (config.keys.size === 0) return; // Auth disabled: accept any key, including none.
  if (key === undefined) throw missingApiKey();
  if (!config.keys.has(key)) throw invalidApiKey();
}

/**
 * Run one search request end to end. Exported so tests can skip HTTP.
 * Response headers beyond the defaults are written into `headers`.
 */
export async function handleSearch(
  searchParams: URLSearchParams,
  deps: {
    config: Config;
    profiles: ProfileSet;
    client: SearxngClient;
    brave?: BraveClient;
    serper?: SerperClient;
    pagemap?: PagemapClient;
  },
  headers: Record<string, string> = {},
): Promise<Partial<CseSearchResponse>> {
  const params = parseParams(searchParams);
  const fieldMask = params.fields !== undefined ? parseFields(params.fields) : undefined;
  checkKey(deps.config, params.key);

  const profile = deps.profiles.get(params.cx);
  const scope = siteScope(params, profile.sites, profile.exclude);
  if (scope.filterOnly) headers[SITE_MODE_HEADER] = 'filter-only';
  const query = buildQueryString(params, profile.sites);
  const language = languageFor(params.lr, params.hl) ?? profile.language;
  const timeRange = params.dateRestrict ? dateRestrictToTimeRange(params.dateRestrict) : null;

  // `searchType=image` SUPERSEDES the profile's categories rather than merging
  // with them: a profile pinned to `categories: [news]` cannot also serve an
  // image search, and the client asking for images is the stronger signal.
  // The cache key in searxng.ts includes categories, so the image and web
  // result sets for the same query never share a cache entry.
  const categories = params.searchType === 'image' ? ['images'] : profile.categories;

  const startedAt = process.hrtime.bigint();
  const { results, dropped, droppedBy, corrections, backend, failedOver, degradedEngines } = await deps.client.fetchWindow(
    {
      query,
      language,
      country: params.gl,
      safesearch: safeToSearxng(params.safe),
      timeRange,
      engines: profile.engines,
      categories,
      searchType: params.searchType,
      sites: scope.sites,
      narrow: scope.narrow,
      exclude: scope.exclude,
    },
    params.start,
    params.num,
    {
      searchBackend: deps.config.searchBackend,
      searchFallback: deps.config.searchFallback,
      ...(deps.brave ? { braveClient: deps.brave } : {}),
      ...(deps.serper ? { serperClient: deps.serper } : {}),
    },
  );
  const searchTime = Number(process.hrtime.bigint() - startedAt) / 1e9;
  if (scope.sites.length + scope.narrow.length + scope.exclude.length > 0) {
    headers[OFF_LIST_HEADER] = String(dropped);
    if (droppedBy.length > 0) headers[OFF_LIST_ENGINES_HEADER] = droppedBy.map(([e, n]) => `${e}=${n}`).join(', ');
  }
  if (failedOver || degradedEngines.length > 0 || backend === 'brave' || backend === 'serper') {
    headers[BACKEND_HEADER] = backend;
  }
  if (degradedEngines.length > 0) {
    headers[DEGRADED_ENGINES_HEADER] = formatDegradedHeader(degradedEngines);
  }

  // Deterministic image post-filtering runs before sorting/slicing so page
  // counts, nextPage, and totalResults reflect only surviving candidates.
  let candidates = results;
  if (params.searchType === 'image' && (params.imgSize !== undefined || params.imgType === 'animated')) {
    const filtered = filterImageResults(results, { imgSize: params.imgSize, imgType: params.imgType });
    candidates = filtered.results;
    if (filtered.filtered > 0) {
      headers[IMG_FILTERED_HEADER] = String(filtered.filtered);
    }
  }

  // Sort before slicing: `sort=date` must reorder the whole result set, not
  // just whichever ten results happen to land on this page.
  const ordered = applySort(candidates, params.sort);
  const window = ordered.slice(params.start - 1, params.start - 1 + params.num);
  const hasMore = ordered.length > params.start - 1 + window.length;

  const response = mapResponse({ params, results: window, hasMore, searchTime, corrections });

  // Pagemap reconstruction runs on the mapped items, after the response is
  // otherwise complete: the profile wins over the environment, and a failure
  // in here can only ever mean "no pagemap", never a failed search. When
  // `?fields=` explicitly excludes pagemap, skip outbound page fetches.
  const pagemapOn = profile.pagemap ?? deps.config.pagemap;
  const pagemapNeeded = fieldMask === undefined || fieldsNeedsPagemap(fieldMask);
  if (pagemapOn && pagemapNeeded && deps.pagemap !== undefined && response.items !== undefined) {
    await deps.pagemap.enrich(response.items);
  }

  return fieldMask !== undefined ? projectFields(response, fieldMask) : response;
}

export function createBridge(opts: BridgeOptions): Bridge {
  const config = opts.config;
  const profiles = opts.profiles ?? loadProfiles(config.profilesFile);
  const brave =
    opts.brave ??
    (config.braveApiKey !== undefined && (config.searchBackend === 'brave' || config.searchFallback === 'brave')
      ? new BraveClient({ apiKey: config.braveApiKey, timeoutMs: config.timeoutMs })
      : undefined);
  const serper =
    opts.serper ??
    (config.serperApiKey !== undefined && (config.searchBackend === 'serper' || config.searchFallback === 'serper')
      ? new SerperClient({ apiKey: config.serperApiKey, baseUrl: config.serperBaseUrl, timeoutMs: config.timeoutMs })
      : undefined);
  const client =
    opts.client ??
    new SearxngClient({
      baseUrls: config.searxngUrls,
      timeoutMs: config.timeoutMs,
      cacheTtlMs: config.cacheTtlMs,
      cacheMax: config.cacheMax,
      searchBackend: config.searchBackend,
      searchFallback: config.searchFallback,
      braveClient: brave,
      serperClient: serper,
    });
  const pagemap =
    opts.pagemap ??
    new PagemapClient({
      maxUrls: config.pagemapMax,
      timeoutMs: config.pagemapTimeoutMs,
      budgetMs: config.pagemapBudgetMs,
      ttlMs: config.pagemapTtlMs,
      cacheMax: config.cacheMax,
      allowPrivateHosts: config.pagemapAllowPrivate,
    });
  const shouldLog = opts.log !== false;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) sendError(res, toApiError(err));
      else res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      sendError(res, notFound('The request URL could not be parsed.'));
      return;
    }

    const started = Date.now();
    const finish = (status: number): void => {
      if (shouldLog) {
        process.stdout.write(`${req.method} ${url.pathname}${url.search} -> ${status} (${Date.now() - started}ms)\n`);
      }
    };

    if (url.pathname === HEALTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(res, notFound(`Method ${req.method} is not supported on ${HEALTH_PATH}.`));
        finish(404);
        return;
      }
      const deep = url.searchParams.get('deep') === '1';
      const health = await probeBackend(config, client, brave, serper, deep);
      const ok =
        config.searchBackend === 'brave'
          ? health.brave === 'ok'
          : config.searchBackend === 'serper'
            ? health.serper === 'ok'
            : health.searxng === 'ok';
      const status = ok ? 200 : 503;
      sendJson(res, status, {
        status: ok ? 'ok' : 'degraded',
        service: 'cse-bridge',
        version: VERSION,
        backend: config.searchBackend,
        ...(config.searchFallback !== 'none' ? { fallback: config.searchFallback } : {}),
        searxng: {
          url: config.searxngUrl,
          ...(config.searxngUrls.length > 1 ? { urls: config.searxngUrls } : {}),
          status: health.searxng,
          probe: deep ? 'search' : 'liveness',
          detail: health.detail,
        },
        ...(brave !== undefined
          ? { brave: { configured: true, ...(health.brave ? { status: health.brave } : {}) } }
          : {}),
        ...(serper !== undefined
          ? { serper: { configured: true, ...(health.serper ? { status: health.serper } : {}) } }
          : {}),
        profiles: profiles.names(),
        profilesSource: profiles.source,
        authRequired: config.keys.size > 0,
        cachedQueries: client.cacheSize,
        pagemap: { enabled: config.pagemap, maxUrls: config.pagemapMax, cachedPages: pagemap.cacheSize },
      });
      finish(status);
      return;
    }

    if (url.pathname !== SEARCH_PATH && url.pathname !== SITE_RESTRICT_PATH) {
      sendError(res, notFound(`No endpoint at ${url.pathname}. This bridge serves ${SEARCH_PATH} (also as ${SITE_RESTRICT_PATH}) and ${HEALTH_PATH}.`));
      finish(404);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, notFound(`Method ${req.method} is not supported on ${url.pathname}.`));
      finish(404);
      return;
    }

    try {
      const headers: Record<string, string> = {};
      const body = await handleSearch(url.searchParams, { config, profiles, client, brave, serper, pagemap }, headers);
      sendJson(res, 200, body, headers);
      finish(200);
    } catch (err) {
      const apiErr = toApiError(err);
      sendError(res, apiErr);
      finish(apiErr.code);
    }
  }

  return {
    server,
    config,
    profiles,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const port = typeof addr === 'object' && addr !== null ? addr.port : config.port;
          resolve({ port, host: config.host });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

async function probeByokBackend(
  name: string,
  client: FallbackSearchBackend | undefined,
  deep: boolean,
): Promise<{ status: 'ok' | 'unreachable'; detail: string }> {
  if (client === undefined) {
    return { status: 'unreachable', detail: `${name} key is not configured.` };
  }
  if (!deep) {
    return {
      status: 'ok',
      detail: `Primary backend is ${name}. Use /healthz?deep=1 to probe it.`,
    };
  }
  try {
    await client.searchPage({ query: 'cse-bridge healthcheck', pageno: 1, safesearch: 0 });
    return { status: 'ok', detail: `${name} reachable.` };
  } catch (err) {
    return {
      status: 'unreachable',
      detail: err instanceof ApiError ? err.detail : String(err),
    };
  }
}

async function probeBackend(
  config: Config,
  client: SearxngClient,
  brave: BraveClient | undefined,
  serper: SerperClient | undefined,
  deep: boolean,
): Promise<{
  searxng: 'ok' | 'unreachable' | 'standby';
  brave?: 'ok' | 'unreachable';
  serper?: 'ok' | 'unreachable';
  detail: string;
}> {
  if (config.searchBackend === 'brave') {
    const probed = await probeByokBackend('Brave Search API', brave, deep);
    return { searxng: 'standby', brave: probed.status, detail: probed.detail };
  }
  if (config.searchBackend === 'serper') {
    const probed = await probeByokBackend('Serper API', serper, deep);
    return { searxng: 'standby', serper: probed.status, detail: probed.detail };
  }

  try {
    if (deep) {
      await client.searchPage({ query: 'cse-bridge healthcheck', pageno: 1, safesearch: 0 });
      return { searxng: 'ok', detail: 'JSON search API reachable and format=json is enabled.' };
    }
    await client.ping();
    return { searxng: 'ok', detail: 'Reachable. Use /healthz?deep=1 to verify format=json is enabled.' };
  } catch (err) {
    return { searxng: 'unreachable', detail: err instanceof ApiError ? err.detail : String(err) };
  }
}

export const VERSION = '1.6.1';

/** Build a bridge from process.env. Used by bin/cse-bridge.js. */
export function bridgeFromEnv(env: NodeJS.ProcessEnv = process.env): Bridge {
  const config = loadConfig(env);
  return createBridge({ config });
}

export { loadConfig, builtinProfiles, SearxngClient, BraveClient, SerperClient, PagemapClient };
export type { Config, ProfileSet };
