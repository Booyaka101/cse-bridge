/**
 * Shared backend HTTP helper used by SearXNG, Brave, and pagemap clients.
 */

import { backendUnavailable } from './errors.ts';

/**
 * Identifies the bridge to every host it talks to: SearXNG, Brave, and (when
 * pagemap reconstruction is on) the result pages themselves. One constant so
 * a site that wants to allow or block us only has to match one string.
 */
export const USER_AGENT = 'cse-bridge';

export interface BackendResponse {
  status: number;
  ok: boolean;
  body: string;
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

/**
 * Fetch a backend JSON endpoint with timeout and error normalization.
 * Always reads and drains the response body before returning so sockets are
 * never left open on error branches.
 */
export async function fetchBackendText(opts: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  label: string;
}): Promise<BackendResponse> {
  let res: Response;
  try {
    res = await opts.fetchImpl(opts.url, {
      headers: {
        'User-Agent': USER_AGENT,
        ...opts.headers,
      },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw backendUnavailable(`${opts.label} did not respond within ${opts.timeoutMs}ms.`);
    }
    throw backendUnavailable(`${opts.label} is unreachable: ${e.message}`);
  }

  const body = await res.text().catch(() => '');
  return { status: res.status, ok: res.ok, body };
}
