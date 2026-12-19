/**
 * Shared backend HTTP and response-normalization helpers used by SearXNG,
 * Brave, Serper, and pagemap clients.
 */

import { backendUnavailable, rateLimited } from './errors.ts';
import { decodeEntities } from './markup.ts';
import type { SearxngResult } from './searxng.ts';

/**
 * Identifies the bridge to every host it talks to: SearXNG, Brave, Serper,
 * and (when pagemap reconstruction is on) the result pages themselves. One
 * constant so a site that wants to allow or block us only has to match one string.
 */
export const USER_AGENT = 'cse-bridge';

export interface BackendResponse {
  status: number;
  ok: boolean;
  body: string;
}

export interface ApiBackendClientOptions {
  apiKey: string;
  timeoutMs: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Strip trailing forward slashes without regex backtracking. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/** Strip URL credentials (userinfo) before logging, headers, or error messages. */
export function stripUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin + trimTrailingSlashes(parsed.pathname);
  } catch {
    return rawUrl.replace(/\/\/[^/@]+@/, '//');
  }
}

/** Redact an API key secret if an upstream error message or proxy ever echoed it. */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length === 0) return text;
  return text.includes(secret) ? text.split(secret).join('[REDACTED]') : text;
}

/** Trim a string value, returning undefined when absent or whitespace-only. */
export function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** Trim and decode HTML entities from a backend text field. */
export function cleanText(v: unknown): string | undefined {
  const raw = nonEmptyString(v);
  if (raw === undefined) return undefined;
  const decoded = decodeEntities(raw).trim();
  return decoded.length > 0 ? decoded : undefined;
}

/** Parse a positive finite numeric dimension into a rounded integer. */
export function positiveInt(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.round(v);
}

/** Format positive numeric width/height pairs into SearXNG's `"W x H"` resolution string. */
export function formatResolution(width: unknown, height: unknown): string | undefined {
  const w = positiveInt(width);
  const h = positiveInt(height);
  return w !== undefined && h !== undefined ? `${w} x ${h}` : undefined;
}

/** True when search options request an image search. */
export function isImageSearch(opts: { searchType?: 'image' | undefined; categories?: string[] | undefined }): boolean {
  return opts.searchType === 'image' || (opts.categories?.includes('images') ?? false);
}

/** Normalize an ISO-3166 alpha-2 country code (uppercase, mapping UK -> GB). */
export function normalizeCountryCode(country: string | undefined): string | undefined {
  if (!country) return undefined;
  const upper = country.trim().toUpperCase();
  const normalized = upper === 'UK' ? 'GB' : upper;
  return /^[A-Z]{2}$/.test(normalized) ? normalized : undefined;
}

/** Validate a decoded JSON response body is a non-null plain object. */
export function assertJsonObject(payload: unknown, serviceName: string): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw backendUnavailable(`${serviceName} returned an invalid JSON payload.`);
  }
  return payload as Record<string, unknown>;
}

/** Build a normalized web `SearxngResult` for a BYOK backend. */
export function buildWebResult(
  engine: string,
  fields: { url: string; title?: string | undefined; content?: string | undefined; publishedDate?: string | undefined },
): SearxngResult {
  return {
    url: fields.url,
    ...(fields.title !== undefined ? { title: fields.title } : {}),
    ...(fields.content !== undefined ? { content: fields.content } : {}),
    ...(fields.publishedDate !== undefined ? { publishedDate: fields.publishedDate } : {}),
    engine,
    engines: [engine],
  };
}

/** Shared base class for API-key-authenticated JSON search backends (Brave, Serper). */
export abstract class ApiBackendClient {
  readonly baseUrl: string;
  protected readonly apiKey: string;
  protected readonly timeoutMs: number;
  protected readonly fetchImpl: typeof fetch;
  private readonly serviceName: string;

  constructor(opts: ApiBackendClientOptions, defaultBaseUrl: string, serviceName: string) {
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs;
    this.baseUrl = trimTrailingSlashes(opts.baseUrl ?? defaultBaseUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.serviceName = serviceName;
  }

  protected fetchJson(req: {
    url: string;
    method?: string;
    headers: Record<string, string>;
    body?: string;
    formatError: (status: number, body: string) => string;
  }): Promise<unknown> {
    const displayBase = stripUrlCredentials(this.baseUrl);
    return fetchBackendJson({
      fetchImpl: this.fetchImpl,
      url: req.url,
      ...(req.method ? { method: req.method } : {}),
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      timeoutMs: this.timeoutMs,
      label: `${this.serviceName} at ${displayBase}`,
      redact: this.apiKey,
      formatError: req.formatError,
    });
  }
}

/**
 * Fetch a backend endpoint with timeout and error normalization.
 * Always reads and drains the response body before returning so sockets are
 * never left open on error branches.
 */
export async function fetchBackendText(opts: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  label: string;
  method?: string;
  body?: string;
  redact?: string;
}): Promise<BackendResponse> {
  let res: Response;
  try {
    res = await opts.fetchImpl(opts.url, {
      ...(opts.method ? { method: opts.method } : {}),
      headers: {
        'User-Agent': USER_AGENT,
        ...opts.headers,
      },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw backendUnavailable(`${opts.label} did not respond within ${opts.timeoutMs}ms.`);
    }
    throw backendUnavailable(`${opts.label} is unreachable: ${redactSecret(e.message, opts.redact)}`);
  }

  const body = await res.text().catch(() => '');
  return { status: res.status, ok: res.ok, body };
}

/**
 * Fetch a JSON API backend, translating HTTP 429 to `rateLimited`, other non-2xx
 * statuses to `backendUnavailable`, and non-JSON payloads to `backendUnavailable`.
 */
export async function fetchBackendJson(opts: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  label: string;
  method?: string;
  body?: string;
  redact?: string;
  formatError: (status: number, body: string) => string;
}): Promise<unknown> {
  const res = await fetchBackendText(opts);

  if (res.status === 429) {
    throw rateLimited(redactSecret(opts.formatError(res.status, res.body), opts.redact));
  }
  if (!res.ok) {
    throw backendUnavailable(redactSecret(opts.formatError(res.status, res.body), opts.redact));
  }

  try {
    return JSON.parse(res.body);
  } catch {
    throw backendUnavailable(`${opts.label} returned a body that is not JSON.`);
  }
}
