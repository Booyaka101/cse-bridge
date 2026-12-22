<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="cse-bridge: Drop-in Google Custom Search JSON API backed by your SearXNG. Change one base URL and keep your client code." src=".github/assets/banner-light.svg" width="100%" />
</picture>

<p align="center">
  <a href="#quickstart"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" />
    <img alt="Quickstart" src=".github/assets/btn-1-light.svg" height="34" />
  </picture></a>&nbsp;
  <a href="docs/migrating-from-google-cse.md"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" />
    <img alt="Migration Guide" src=".github/assets/btn-2-light.svg" height="34" />
  </picture></a>&nbsp;
  <a href="https://github.com/Booyaka101/cse-bridge/releases/tag/v1.6.0"><picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" />
    <img alt="Release v1.6.0" src=".github/assets/btn-3-light.svg" height="34" />
  </picture></a>
</p>

<p align="center">
  <a href="https://github.com/Booyaka101/cse-bridge/releases"><img alt="GitHub release" src="https://img.shields.io/github/v/release/Booyaka101/cse-bridge?style=flat-square&label=release&labelColor=181816&color=c24d2c" /></a>
  <a href="https://www.npmjs.com/package/cse-bridge"><img alt="npm version" src="https://img.shields.io/npm/v/cse-bridge?style=flat-square&label=npm&labelColor=181816&color=c24d2c" /></a>
  <a href="https://github.com/Booyaka101/cse-bridge/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/cse-bridge/ci.yml?branch=main&style=flat-square&label=ci&labelColor=181816&color=1f6f4a" /></a>
  <a href="https://github.com/Booyaka101/cse-bridge/actions/workflows/guards.yml"><img alt="Guards status" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/cse-bridge/guards.yml?branch=main&style=flat-square&label=guards&labelColor=181816&color=1f6f4a" /></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/github/license/Booyaka101/cse-bridge?style=flat-square&label=license&labelColor=181816&color=5c5a54" /></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> &nbsp;&middot;&nbsp;
  <a href="#find-your-call-sites">Scan Call Sites</a> &nbsp;&middot;&nbsp;
  <a href="#architecture">Pipeline</a> &nbsp;&middot;&nbsp;
  <a href="#telemetry">Telemetry</a> &nbsp;&middot;&nbsp;
  <a href="#does-my-client-actually-work-unchanged">Clients</a> &nbsp;&middot;&nbsp;
  <a href="#reference">Reference</a> &nbsp;&middot;&nbsp;
  <a href="#limitations">Limitations</a>
</p>

**Google is shutting off the Custom Search JSON API on 2027-01-01. This keeps your code running by changing one base URL.**

> "The Custom Search JSON API is closed to new customers. Existing Custom Search JSON API customers have until January 1, 2027 to transition to an alternative solution."
> [Google, Custom Search JSON API overview](https://developers.google.com/custom-search/v1/overview)

Google's suggested replacement is Vertex AI Search, a different API, a different response shape, and a paid product. Every line you wrote against `customsearch/v1` has to be rewritten.

`cse-bridge` is the other option: a small self-hosted HTTP service that speaks Google's `customsearch/v1` **wire format** on top of your own [SearXNG](https://github.com/searxng/searxng) instance. Your client library, your parsing code, your pagination loop, and your `cx` values all stay exactly as they are.

```diff
- customsearch({version: 'v1'})
+ customsearch({version: 'v1', rootUrl: 'http://localhost:8080/'})
```

No API keys. No per-query fees. No account. It is your machine talking to your SearXNG.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
  <img alt="cse-bridge terminal replay showing startup and call-site scan output" src=".github/assets/demo-light.svg" width="100%" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Quickstart

```bash
git clone https://github.com/Booyaka101/cse-bridge.git
cd cse-bridge
docker compose up -d
```

That is the whole install. (A prebuilt image is also on GHCR, `ghcr.io/booyaka101/cse-bridge`, which the compose file uses automatically once pulled; `docker compose up -d` builds locally either way.) Now make the call you were already making:

```bash
curl 'http://localhost:8080/customsearch/v1?key=k&cx=default&q=rust%20async%20runtime&num=3'
```

<details>
<summary><strong>Example unedited JSON response from the compose stack</strong></summary>

```json
{
  "kind": "customsearch#search",
  "url": {
    "type": "application/json",
    "template": "https://www.googleapis.com/customsearch/v1?q={searchTerms}&num={count?}&start={startIndex?}&cx={cx?}"
  },
  "queries": {
    "request": [
      {
        "title": "Google Custom Search - rust async runtime",
        "totalResults": "6",
        "searchTerms": "rust async runtime",
        "count": 3,
        "startIndex": 1,
        "inputEncoding": "utf8",
        "outputEncoding": "utf8",
        "safe": "off",
        "cx": "default"
      }
    ],
    "nextPage": [ { "startIndex": 4, "count": 3, "...": "..." } ]
  },
  "searchInformation": {
    "searchTime": 1.409902324,
    "formattedSearchTime": "1.41",
    "totalResults": "6",
    "formattedTotalResults": "6"
  },
  "items": [
    {
      "kind": "customsearch#result",
      "title": "The Async Ecosystem - Asynchronous Programming in Rust",
      "htmlTitle": "The Async Ecosystem - Asynchronous Programming in Rust",
      "link": "https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html",
      "displayLink": "rust-lang.github.io",
      "snippet": "The Async Ecosystem Rust currently provides only the bare essentials for writing async code. Importantly, executors, tasks, reactors, combinators, and low-level I/O futures and traits are not yet provided in the standard library. ...",
      "htmlSnippet": "The Async Ecosystem Rust currently provides only the bare essentials for writing async code. ...",
      "formattedUrl": "https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html",
      "htmlFormattedUrl": "https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html"
    }
  ]
}
```

That is a real, unedited response from the stack above. Real results, from real engines, in Google's shape.

</details>

> **Port 8080 already taken?** Put `CSE_BRIDGE_HOST_PORT=8081` in a `.env` next to `docker-compose.yml`.

### Install without Docker

Requires Node 22 or newer and a SearXNG instance with JSON output enabled. The package has **zero runtime dependencies**.

```bash
npm install -g cse-bridge
SEARXNG_URL=http://localhost:8888 cse-bridge
```

```
cse-bridge 1.6.0
  listening   http://localhost:8080
  endpoint    http://localhost:8080/customsearch/v1
  backend     http://localhost:8888
  profiles    default, docs, news, code (from profiles.yml)
  auth        disabled (any key accepted)
  pagemap     off
```

### The one thing SearXNG needs

SearXNG does not serve JSON unless you turn it on. From [the SearXNG search API docs](https://docs.searxng.org/dev/search_api.html): *"Format needs to be activated in `search:`"*. In `settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

The bundled `searxng/settings.yml` already does this, so `docker compose up` just works. If you point at your own instance and forget, the bridge tells you exactly what to fix instead of failing mysteriously:

```json
{"error":{"code":503,"message":"The service is currently unavailable.","errors":[{"message":"SearXNG at http://localhost:8888 returned HTML, not JSON. Enable it in settings.yml:\n  search:\n    formats:\n      - html\n      - json","domain":"global","reason":"backendError"}],"status":"UNAVAILABLE"}}
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="cse-bridge request pipeline across 5 stages" src=".github/assets/pipeline-light.svg" width="100%" />
</picture>

## Find your call sites

Before changing anything, list what there is to change. In your project's root, with Node 22 or newer:

```bash
npx cse-bridge@latest scan .
```

```
needs-change  python-client  app.py:12
    client_options=ClientOptions(api_endpoint="http://localhost:8080")
repointed     python-client  app.py:17
needs-change  raw-url        web/search.js:2
    swap the host: http://localhost:8080/customsearch/v1

3 call sites: 2 need a change, 1 already repointed, 0 out of scope
```

It knows the Node, Python, LangChain (Python and JS), Go, Java, Ruby, PHP, and .NET clients, Semantic Kernel's Google connector, and raw `googleapis.com/customsearch` URLs, and under each call site that still goes to Google it prints the one change from the [migration guide](docs/migrating-from-google-cse.md). Pass `--bridge-url https://search.internal` if the bridge won't be on `localhost:8080`, and `--json` for a machine-readable report. It exits 1 while any call site still needs a change, so it can gate CI.

<details>
<summary><strong>Scanner matching rules and ignore behavior</strong></summary>

A call site counts as repointed when that change is in the call itself or within 5 lines of it, as in a builder chain, an options variable the call uses, or an assignment after construction. Pages that embed Google's search widget (`cse.js`, `<gcse:search>`) are listed as out of scope and don't affect the exit code, since the bridge serves only the JSON API.

It reads code line by line. A URL assembled from parts won't be found, and an endpoint set more than 5 lines from the constructor (in a shared options object, say) shows as needs-change when it isn't. It can't tell where an override points either, so any `rootUrl`, `api_endpoint` or `client_options=` within those 5 lines counts, unless it sits in a trailing comment, on a line naming a `googleapis.com` host, or inside some other call, such as `google.options()` or another Google client's constructor, even one sitting next to the Custom Search call in the same object or list. A setter chained onto another service's builder, or assigned to another service once it's built, still counts. When two call sites share those lines, an override goes to the call it's written in, else to the call that uses the variable it's assigned to. Lines that start with a comment marker are ignored, but the inside of a docstring or a multi-line comment is still read. Treat a clean scan as a good sign rather than proof.

In a git repository it skips whatever `.gitignore` excludes, unless you name that directory on the command line. `node_modules`, `vendor`, `dist`, `build`, `target`, `coverage`, `site-packages`, `__pycache__` and the usual virtualenv and framework build directories are skipped everywhere, and so is any directory holding a `pyvenv.cfg`. So are binaries and files over 2 MB, with a warning for source files. In Markdown only fenced code blocks count, and in a Jupyter notebook only code cells do.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Does my client actually work unchanged?

These four are verified end to end against a live stack. Full recipes in [docs/migrating-from-google-cse.md](docs/migrating-from-google-cse.md).

**Node (`@googleapis/customsearch`)**

```js
import { customsearch } from '@googleapis/customsearch';

const client = customsearch({ version: 'v1', rootUrl: 'http://localhost:8080/' });
const res = await client.cse.list({ q: 'test', cx: 'default', auth: 'k' });
console.log(res.data.items.length); // 10
```

**Python (`google-api-python-client`)**

```python
from google.api_core.client_options import ClientOptions
from googleapiclient.discovery import build

service = build("customsearch", "v1", developerKey="k",
                client_options=ClientOptions(api_endpoint="http://localhost:8080"))
res = service.cse().list(q="test", cx="default").execute()
print(len(res["items"]))  # 10
```

**LangChain (`GoogleSearchAPIWrapper`)**

```python
search = GoogleSearchAPIWrapper(google_api_key="k", google_cse_id="default")
search.search_engine = build("customsearch", "v1", developerKey="k",
                             client_options=ClientOptions(api_endpoint="http://localhost:8080"))
search.run("test")
```

**curl / anything else:** swap `https://www.googleapis.com` for `http://localhost:8080`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="cse-bridge measured telemetry" src=".github/assets/metrics-light.svg" width="100%" />
</picture>

### Pagination, and why there is a cache

This is the part that quietly breaks naive implementations. SearXNG merges several engines into each page, and those engines have varying latency; some drop out entirely. Ask the same query twice, seconds apart, and the results come back **in a different order**. Page straight through and `start=11` re-serves links that `start=1` already showed.

Measured against a live instance without a cache: `start=1,11,21` returned 30 links, only **28 unique**.

So `cse-bridge` resolves a query to a stable, de-duplicated result set and pages *within* it for `CSE_BRIDGE_CACHE_TTL_MS`, the way Google behaves. With the cache on, the same three requests return **30 links, 30 unique**. A cached deep page also costs zero backend calls.

Set `CSE_BRIDGE_CACHE_TTL_MS=0` to disable it, and expect overlapping pages.

### `totalResults` is honest

SearXNG's JSON payload is exactly `{query, results, answers, corrections, infoboxes, suggestions, unresponsive_engines}` (verified in [`get_json_response`](https://github.com/searxng/searxng/blob/master/searx/webutils.py)). **There is no result-count field.** Anything a bridge reports as `totalResults` is synthesized.

`cse-bridge` reports a **lower bound**: everything it has actually walked past, plus one more page's worth only when a next page genuinely exists. It grows monotonically as you page (20 -> 30 -> 40) so `while start < totalResults` loops keep advancing, and it is never `"0"` while `items` exist.

It is not a real total, and it does not pretend to be. What it will never do is invent one; the obvious wrong answer is `len(results) * 100`, which sends clients paging into empty space.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Reference

<details>
<summary><strong>Configuration, failover, and BYOK backends (Brave Search and Serper.dev)</strong></summary>

All configuration is environment variables. Every one has a working default.

| Variable | Default | What it does |
| --- | --- | --- |
| `SEARXNG_URL` | `http://localhost:8888` | Your SearXNG instance. Must have `json` in `search.formats`. Used when `SEARXNG_URLS` is unset. |
| `SEARXNG_URLS` | *(unset)* | Comma-separated pool of SearXNG URLs tried in order with cooldown failover. Overrides `SEARXNG_URL` when set. |
| `BRAVE_API_KEY` | *(unset)* | Optional Brave Search API key (`X-Subscription-Token`) for `SEARCH_BACKEND=brave` or `SEARCH_FALLBACK=brave`. |
| `SERPER_API_KEY` | *(unset)* | Optional Serper.dev API key (`X-API-KEY`) for `SEARCH_BACKEND=serper` or `SEARCH_FALLBACK=serper`. |
| `SERPER_BASE_URL` | `https://google.serper.dev` | Optional Serper.dev base URL override (useful for proxies or offline testing). |
| `SEARCH_BACKEND` | `searxng` | Primary backend: `searxng`, `brave`, or `serper`. Requires the matching API key for `brave` or `serper`. |
| `SEARCH_FALLBACK` | `none` | Fallback when all SearXNG instances fail or blackout: `none`, `brave`, or `serper`. Requires the matching API key for `brave` or `serper`. |
| `PORT` | `8080` | Listen port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `CSE_BRIDGE_KEYS` | *(unset)* | Comma-separated accepted `key` values. **Unset means the `key` param is not checked at all.** |
| `PROFILES_FILE` | `profiles.yml` | `cx` -> backend profile map. A missing file is fine. |
| `CSE_BRIDGE_TIMEOUT_MS` | `20000` | Per-request backend timeout. |
| `CSE_BRIDGE_CACHE_TTL_MS` | `300000` | How long a query's result set stays stable. `0` disables caching. See [Pagination](#pagination-and-why-there-is-a-cache). |
| `CSE_BRIDGE_CACHE_MAX` | `256` | Max distinct queries held in the cache. |
| `CSE_BRIDGE_PAGEMAP` | `off` | `on` rebuilds `item.pagemap` by fetching the result pages. A profile's `pagemap:` key overrides this. |
| `CSE_BRIDGE_PAGEMAP_MAX` | `10` | Result pages fetched per request; results sharing a page count once. `0` disables fetching. |
| `CSE_BRIDGE_PAGEMAP_TIMEOUT_MS` | `3000` | Deadline for one page. |
| `CSE_BRIDGE_PAGEMAP_BUDGET_MS` | `9000` | Deadline for the whole enrichment pass. Defaults to 3x the per-URL timeout. Items not reached in time come back bare. |
| `CSE_BRIDGE_PAGEMAP_TTL_MS` | `3600000` | How long a fetched page stays cached. |
| `CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE` | `off` | `on` lets pagemap fetch loopback and private addresses. Only needed for an intranet index. |

Hosted or shared SearXNG containers frequently hit upstream CAPTCHAs or rate limits and answer HTTP 200 with `results: []` and populated `unresponsive_engines`. Rather than serving that blackout as an empty search result, `cse-bridge` detects `results: []` with non-empty `unresponsive_engines` on page 1, puts that SearXNG instance into a 30-second cooldown, and fails over automatically:

- **Multi-instance SearXNG pool:** set `SEARXNG_URLS=http://sx1:8888,http://sx2:8888` to fail over in order across multiple instances. When page 1 returns results alongside partial `unresponsive_engines`, the bridge keeps serving those results with HTTP 200. When a genuine query has no matches (`unresponsive_engines: []`), it still returns HTTP 200 without `items`.
- **Brave Search API (optional BYOK):** set `BRAVE_API_KEY` with `SEARCH_FALLBACK=brave` to fall back to Brave's `/res/v1/web/search` and `/res/v1/images/search` endpoints when all SearXNG instances fail or black out, or set `SEARCH_BACKEND=brave` to run directly on Brave without SearXNG.
- **Serper.dev Google-index API (optional BYOK):** set `SERPER_API_KEY` with `SEARCH_FALLBACK=serper` or `SEARCH_BACKEND=serper` to query Google's index via Serper's `POST /search` and `POST /images` endpoints (`X-API-KEY`). Supports `gl`, `hl`, `tbs` (`dateRestrict`), web results (`organic[]`), and image results (`images[]`) including real `image.thumbnailWidth` and `image.thumbnailHeight`.
- **Exhausted error envelopes:** if every configured backend fails after a rate-limit or CAPTCHA blackout, the bridge returns a Google-shaped `429` (`RESOURCE_EXHAUSTED`) naming the suspended engines instead of silently returning zero items.
- **Diagnostic headers:** responses that used failover, Brave, Serper, or hit degraded upstream engines include `x-cse-bridge-backend` and `x-cse-bridge-degraded-engines`.

</details>

<details>
<summary><strong>Profiles (<code>cx</code>), importing your PSE, and HTTP endpoints</strong></summary>

### Profiles: what your `cx` means now

Google's `cx` identified a Programmable Search Engine. Here it selects a block in `profiles.yml`, so a client you cannot edit keeps sending its existing `cx` and **you** decide server-side what it searches:

```yaml
default:
  description: General web search across the instance's enabled engines.
  categories: [general]

docs:
  categories: [general]
  sites: [docs.rs, doc.rust-lang.org]   # only results from these sites

news:
  categories: [news]
  pagemap: true          # rebuild item.pagemap for this cx only
```

An unknown `cx` falls back to `default`. It is never an error, because a migrating client cannot change the `cx` it sends.

### Bringing your PSE over

Most Programmable Search Engines are a list of sites, and Google lets you download that list. On your engine's **Overview** page in the control panel, click **Download** in the **Search features** section, once for the annotations file and once for the context file. Then, in the directory with `docker-compose.yml`:

```bash
npx cse-bridge@latest import annotations.xml context.xml --cx 0123456789abcdef0 --write
docker compose restart cse-bridge
curl 'http://localhost:8080/customsearch/v1?key=k&cx=0123456789abcdef0&q=diet'
```

Use the `cx` your clients already send. `--write` appends a profile to `./profiles.yml` (or `$PROFILES_FILE`) and won't overwrite a `cx` that is already there. Leave it off to print the YAML and look first. The context file is what says which label means "include" and which means "exclude"; the import can guess from Google's default label names without it, but pass it if you have it. It is also the only way to tell an engine set to search the entire web: there the site list is only boosted (mode `BOOST`), the bridge has no boost, and just the excludes are imported.

A PSE covering WebMD's health pages but not its cancer section comes out as:

```yaml
webmd:
  sites:
    - "www.webmd.com/hw/*"
  exclude:
    - "www.webmd.com/hw/cancer/*"
```

`sites` and `exclude` use Google's pattern syntax. A bare host (`example.com`) covers the host and all its subdomains, and so does `*.example.com`. `example.com/docs/*` is everything under `/docs`. A pattern with no star is that one page. Excludes win over includes. The 1.2 key `site:` still works and keeps the meaning of Google's `site:` operator, so `site: docs.python.org/3` covers everything under `/3`, where `sites: [docs.python.org/3]` would be that one page.

The list is enforced by checking every result the backend returns, before anything is paged or counted. That check is the part doing the work. SearXNG passes `site:` through to each engine, and not every engine honours it: with a three-site profile and 20 queries, SearXNG's bing engine returned 193 of 196 results from other sites. Through the check, none, but also very little at all: bing kept 3 results across those 20 queries. So point a site-restricted cx at engines that honour `site:` (`engines:` on the profile). In the same run `google cse` returned 70 of 70 on-list. Every response on a site-restricted cx carries `x-cse-bridge-off-list`, the number of distinct backend results the check has thrown away for that query, so a leaky engine shows up as a big number next to a short page. `x-cse-bridge-off-list-engines` counts the same drops per engine (`bing=9, qwant=1`) to tell you which one.

Up to 8 patterns also go to the backend as `(site:a OR site:b ...)`, so the engines do most of the narrowing and the check catches the rest. A longer list is sent with no `site:` at all, only the check enforces it, and the response carries `x-cse-bridge-site-mode: filter-only` so you can tell. Expect fewer results per query in that mode, since the engines are searching the whole web and most of it gets dropped. The bridge fetches up to 12 backend pages per query looking for on-list results, so a leaky engine or a filter-only list costs more backend calls per request, not just fewer results.

A client's `siteSearch` can narrow a cx but not widen it. `siteSearch=x` searches `x` within the cx's list, and `siteSearchFilter=e` removes `x` from it. Like Google's, `siteSearch` is a `site:` value, so `example.com/blog` covers the whole blog. A `siteSearch` that can't overlap the list gets an empty result without a backend call.

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /customsearch/v1` | The Google-shaped search endpoint. |
| `GET /customsearch/v1/siterestrict` | The same, for code written against Google's Site Restricted API, which stopped serving in January 2025. |
| `GET /healthz` | Liveness plus backend reachability. |
| `GET /healthz?deep=1` | Also runs a real query, proving `format=json` is enabled. |

`/healthz` deliberately does *not* search. A 30-second container healthcheck firing real queries would get your instance rate-limited by upstream engines.

</details>

<details>
<summary><strong>Supported parameters, <code>fields</code> masks, and image filtering</strong></summary>

`key`, `cx`, `q`, `num`, `start`, `hl`, `lr`, `gl`, `safe`, `siteSearch`, `siteSearchFilter`, `dateRestrict`, `fileType`, `exactTerms`, `excludeTerms`, `orTerms`, `hq`, `sort`, `searchType`, `imgSize`, `imgType`, `imgColorType`, `imgDominantColor`, `fields`.

A few behaviours are worth knowing:

- **`num` above 10 clamps to 10** instead of erroring. Google rejects it; clamping is friendlier and keeps `start=1,11,21` loops walking.
- **`start` above 91 returns Google's exact error envelope**, including `status: "INVALID_ARGUMENT"` and `errors[0].reason: "badRequest"`.
- **`start=0` reads as the first page**, since Semantic Kernel's Google connector sends it. Below 0 is a 400.
- **`dateRestrict`** (`d7`, `m6`, ...) maps onto SearXNG's coarser `day`/`week`/`month`/`year` buckets, always rounding **up**, so you get a superset of what you asked for, never a subset. On Brave it maps to `pd`/`pw`/`pm`/`py` for web search, and on Serper.dev it maps to `tbs` (`qdr:d`/`qdr:w`/`qdr:m`/`qdr:y`).
- **`siteSearch`, `fileType`, `exactTerms`, `excludeTerms`, `orTerms`, `hq`** become search operators in the backend query (`orTerms` joins words as `(a OR b)`, and `hq` appends extra query terms). `siteSearch` is also checked against every result, and stays inside the cx's site list.
- **`gl`** is forwarded as `country` when using the Brave Search backend, and as `gl` when using Serper.dev.
- **`sort=date`** reorders by the `publishedDate` SearXNG attaches to news and paper results; undated results keep their relevance order and sit last.
- **`searchType=image`** switches to SearXNG's `images` category. `image` is the only accepted value, exactly as on Google.
- **`fields`** supports Google's partial-response selector grammar: comma lists (`kind,items`), slash paths (`searchInformation/totalResults`, `queries/request/searchTerms`), nested parentheses on objects and arrays (`items(title,link,image(width,height))`), and `*` wildcards. Malformed masks return Google's 400 `INVALID_ARGUMENT` envelope. Requests whose `fields` mask excludes `pagemap` skip outbound `pagemap` page fetches automatically, and `fields` is excluded from the backend result-set cache key so different masks share cached results:

  ```bash
  curl 'http://localhost:8080/customsearch/v1?key=k&cx=default&q=rust+async&fields=searchInformation/totalResults,items(title,link)'
  ```

- **`imgSize` and `imgType=animated`** are enforced deterministically on `searchType=image` requests. `imgSize` filters parsed `max(width, height)` into Google's bands (`icon`: <= 128, `small`: <= 400, `medium`: 401..800, `large`: 801..1600, `xlarge`: 1601..2400, `xxlarge`: 2401..4096, `huge`: > 4096); candidates lacking reported dimensions are dropped when sized matches survive and kept as a fallback when no sized results survive. `imgType=animated` appends a `filetype:gif` hint (unless `fileType` is already set) and keeps `image/gif`, `.gif` URLs, or animated `.webp` indicators. Whenever candidates are dropped, the bridge emits `x-cse-bridge-img-filtered: <count>`. Other `imgType` values, `imgColorType`, and `imgDominantColor` are strictly validated against Google's enums and accepted for compatibility.

</details>

<details>
<summary><strong>Image search (<code>searchType=image</code>)</strong></summary>

`searchType=image` works with the same one-line base-URL change as everything else. The `link` of each item is the **image file itself** (what Google promises, since clients hotlink it into `<img>` tags), and the page it was found on is `image.contextLink`:

```bash
curl 'http://localhost:8080/customsearch/v1?key=k&cx=default&q=red%20panda&searchType=image&num=1'
```

```json
{
  "kind": "customsearch#search",
  "url": {
    "type": "application/json",
    "template": "https://www.googleapis.com/customsearch/v1?q={searchTerms}&num={count?}&start={startIndex?}&cx={cx?}"
  },
  "queries": {
    "request": [
      {
        "title": "Google Custom Search - red panda",
        "totalResults": "2",
        "searchTerms": "red panda",
        "count": 1,
        "startIndex": 1,
        "inputEncoding": "utf8",
        "outputEncoding": "utf8",
        "safe": "off",
        "cx": "default",
        "searchType": "image"
      }
    ],
    "nextPage": [ { "startIndex": 2, "count": 1, "...": "..." } ]
  },
  "searchInformation": {
    "searchTime": 0.0000863,
    "formattedSearchTime": "0.00",
    "totalResults": "2",
    "formattedTotalResults": "2"
  },
  "items": [
    {
      "kind": "customsearch#result",
      "title": "50 Adorable Facts About The Red Pandas You Have To Know | Facts.net",
      "htmlTitle": "50 Adorable Facts About The Red Pandas You Have To Know | Facts.net",
      "link": "https://facts.net/wp-content/uploads/2020/08/AdobeStock_209028852.jpeg",
      "displayLink": "facts.net",
      "snippet": "50 Adorable Facts About The Red Pandas You Have To Know | Facts.net",
      "htmlSnippet": "50 Adorable Facts About The Red Pandas You Have To Know | Facts.net",
      "formattedUrl": "https://facts.net/wp-content/uploads/2020/08/AdobeStock_209028852.jpeg",
      "htmlFormattedUrl": "https://facts.net/wp-content/uploads/2020/08/AdobeStock_209028852.jpeg",
      "image": {
        "contextLink": "https://facts.net/nature/animals/red-panda-facts",
        "thumbnailLink": "https://ts1.mm.bing.net/th?id=OIP.I_aIcVvl98DbktQmP297ugHaE7&pid=15.1",
        "width": 4000,
        "height": 2666
      }
    }
  ]
}
```

That is a real response from the compose stack (only `nextPage` is elided; the 0.00 `searchTime` is the result-set cache answering). Worth knowing:

- **`width`/`height`** are parsed from the `resolution` SearXNG reports; **`byteSize`** from its human-readable `filesize` (1 KB = 1024); **`mime`/`fileFormat`** from `img_format` (`jpg` -> `image/jpeg`). When an engine does not report one of these, the field is **omitted**, never guessed. The example above has no `mime` because that engine sent no format.
- **A result whose image URL is missing is dropped entirely** rather than emitted with a page URL as `link`. An item that claims to be an image but links to an HTML page breaks hotlinking clients silently.
- **`searchType=image` supersedes the profile's `categories`** rather than merging with them: a `cx` pinned to `categories: [news]` cannot also be an image engine, and the client asking for images is the stronger signal. Everything else about the profile (its site list, language, engines) still applies.
- **Image and web result sets for the same query are cached separately**, so alternating between them never leaks results across.

</details>

<details>
<summary><strong>Structured data: rebuilding <code>pagemap</code></strong></summary>

Google's `item.pagemap` carried the structured data it had scraped from each result page: `metatags`, schema.org objects, `cse_image`, `cse_thumbnail`. SearXNG returns none of that, so code that read `item["pagemap"]["metatags"][0]["og:image"]` breaks on migration.

The bridge can rebuild it. Off by default, because it makes the bridge fetch the result pages:

```bash
CSE_BRIDGE_PAGEMAP=on cse-bridge
```

Or per `cx`, which wins over the environment either way:

```yaml
docs:
  categories: [general]
  pagemap: true
```

A real result from the compose stack with it on:

```json
{
  "link": "https://users.rust-lang.org/t/async-await-and-multi-thread-tokio-runtime/110107",
  "title": "Async/await and multi-thread Tokio runtime - help - The Rust Programming Language Forum",
  "pagemap": {
    "metatags": [
      {
        "description": "Hey guys! I'm trying to grasp async/await usage with Tokio runtime. ...",
        "generator": "Discourse 2026.9.0-latest",
        "og:site_name": "The Rust Programming Language Forum",
        "og:type": "website",
        "twitter:card": "summary",
        "og:image": "https://us1.discourse-cdn.com/flex019/uploads/rust_lang/original/2X/8/83e41956eccfd67ad6ff76f15a2c22e58db31d4f.svg",
        "og:title": "Async/await and multi-thread Tokio runtime",
        "article:published_time": "2024-04-17T19:15:04+00:00"
      }
    ],
    "qapage": [
      { "name": "Async/await and multi-thread Tokio runtime", "datepublished": "2024-04-17T19:15:04.626Z" }
    ],
    "question": [
      { "answercount": "10", "upvotecount": "0", "name": "Async/await and multi-thread Tokio runtime", "...": "..." }
    ],
    "person": [
      { "name": "frozenspider", "url": "https://users.rust-lang.org/u/frozenspider" },
      { "name": "parasyte", "url": "https://users.rust-lang.org/u/parasyte" }
    ],
    "cse_image": [ { "src": "https://us1.discourse-cdn.com/flex019/uploads/rust_lang/original/2X/8/83e41956eccfd67ad6ff76f15a2c22e58db31d4f.svg" } ],
    "cse_thumbnail": [ { "src": "https://us1.discourse-cdn.com/flex019/uploads/rust_lang/original/2X/8/83e41956eccfd67ad6ff76f15a2c22e58db31d4f.svg" } ]
  }
}
```

(Elided for length: the `metatags` object had 20 keys, `person` had 11 entries, and there was an `answer` array.)

### What goes in it

| Key | Comes from |
| --- | --- |
| `metatags` | `<meta name=...>` and `<meta property=...>`. The key is **exactly as the page wrote it**: `og:title` keeps its case, a bare `name` is lowercased. That is what Google did. |
| Lowercased schema.org type (`qapage`, `product`, `newsarticle`, ...) | `<script type="application/ld+json">`, including every node in an `@graph`, and microdata `itemtype`/`itemprop`. |
| `cse_image`, `cse_thumbnail` | `[{ "src": ... }]` from the first of `og:image`, `og:image:secure_url`, `twitter:image`, `twitter:image:src` that resolves to an http(s) URL. |
| Anything in a literal `<PageMap>` block | Pages that publish Google's own `<PageMap>` markup. It wins over a DataObject of the same name, since the site meant it literally. |

**When nothing parses, the `pagemap` key is absent**, not an empty object. Nothing is ever synthesized to fill a gap.

### What it costs

Per request the bridge fetches up to `CSE_BRIDGE_PAGEMAP_MAX` (10) result **pages**, 4 at a time, each with a 3s deadline, under a 9s deadline for the whole pass. Results that share a page share one fetch, and the fragment is ignored, so ten images from one gallery or three `#section` links cost a single request and all of them get the pagemap. A page that is slow, unreachable, not HTML, or redirects more than twice leaves that item bare and the search still returns 200. Bodies are capped at 512 KB and reading stops at `</head>`. Pages are cached by URL for an hour, so a repeated query costs nothing.

Because these are URLs a search backend chose, pagemap refuses loopback, RFC1918, link-local and CGNAT addresses and `.internal`/`.local` names. Set `CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE=on` if you are indexing an intranet. That check resolves the hostname you were sent, not the socket, so it is not proof against DNS rebinding. Do not point a public bridge at a private network.

### Where it will not match Google

- Data Google built rather than read. Its index held objects the page never published, and those cannot be recovered from the page.
- `cse_thumbnail` `width` and `height`. Those described Google's own thumbnail crop. The bridge emits `src` only, rather than inventing dimensions.
- Anything below `</head>`. Microdata in the body is not scanned, so a page that puts its only schema.org markup in the footer parses to nothing.
- Anything past the 512 KB read cap. A few big sites (YouTube, for one) put a megabyte of inline script above their `og:` tags, so the read stops before reaching them and the item comes back with almost nothing. Google crawled the whole page; the bridge deliberately does not.
- Google's 50-attribute and 1024-character caps are applied; a value longer than that is dropped, not truncated. Google also documented dropping `description` and a few other tags, but its live API returned them, so the bridge keeps them.

</details>

<details>
<summary><strong>Running the tests</strong></summary>

```bash
npm install
npm test
```

```
# tests 438
# suites 73
# pass 438
# fail 0
```

Node's built-in test runner, no framework. The suite runs fully offline against a fake backend. To also run the live checks against a real instance:

```bash
docker compose up -d
CSE_BRIDGE_LIVE=1 SEARXNG_URL=http://localhost:8888 npm test
```

</details>

<details>
<summary><strong>Prior art and further reading</strong></summary>

[`brcrusoe72/agent-search`](https://github.com/brcrusoe72/agent-search) also wraps SearXNG, but exposes its own `/search` API for AI agents. That is a different shape requiring code changes. `cse-bridge` exists for the opposite case: you have code you do **not** want to change.

[`rondeo-balos/tp-custom-search-api`](https://github.com/rondeo-balos/tp-custom-search-api) is an abandoned, unlicensed 270-line prototype of this same idea. It is worth reading as a list of what to get right: it computes `totalResults` from a `number_of_results` key that does not exist in SearXNG's JSON (falling back to a fabricated `len(results) * 100`), emits no `nextPage`/`previousPage`, copies `htmlTitle`/`htmlSnippet` through unescaped, and validates neither `num` nor `start`. All four are covered by tests here.

- **[Why `totalResults` and pagination are the hard parts](https://dev.to/booyaka101/google-kills-the-custom-search-json-api-on-2027-01-01-here-is-a-self-hosted-drop-in-3nk0)**: a longer write-up of the two problems above, with the measurements.
- Discussion on [r/selfhosted](https://old.reddit.com/r/selfhosted/comments/1vb7psc/new_project_megathread_week_of_30_jul_2026/p1g1hof/).
- Background: the [Hacker News thread on the shutdown](https://news.ycombinator.com/item?id=48942250) is worth reading for what people are migrating to. Note it is archived, so you cannot reply to it.

**The most useful thing you can report:** a client library that will *not* accept an endpoint override. The whole premise of this project is that yours will. Node, Python, LangChain and the others in [the migration guide](docs/migrating-from-google-cse.md#go-java-ruby-php-net) were each run against the bridge with the real client library. LangChain JS's `GoogleCustomSearch` is the one known exception so far, and the guide has [a subclass](docs/migrating-from-google-cse.md#langchain-js-googlecustomsearch) that gets around it. If you hit one that can't be repointed, please [open an issue](https://github.com/Booyaka101/cse-bridge/issues); that is the case that breaks the premise and I want to know about it.

Bug reports, missing CSE parameters, and SearXNG engine configurations that produce noticeably better results are all welcome.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Limitations

Worth knowing before you migrate:

- **`totalResults` is a lower bound, not an estimate of the web.** If your code displays "about 1,240,000 results", it will now show a much smaller honest number.
- **100 results maximum per query** (`start` <= 91), same as Google.
- **`pagemap` is reconstructed from the page, not from Google's index.** SearXNG extracts none of it, so with `CSE_BRIDGE_PAGEMAP=on` the bridge fetches the result pages itself and rebuilds `metatags`, schema.org DataObjects from JSON-LD and microdata, `cse_image`/`cse_thumbnail`, and any literal `<PageMap>` block. It is off by default. What it cannot give you: DataObjects that only ever existed because **Google** built them, and `cse_thumbnail` `width`/`height`, which were the dimensions of Google's own crop. Those are omitted rather than guessed.
- **`image.thumbnailWidth` and `image.thumbnailHeight`** are populated honestly when the active backend reports them (Serper.dev `/images`) and omitted on SearXNG and Brave rather than guessed. `width`, `height`, `byteSize`, `mime` and `fileFormat` appear whenever the engine reports the underlying data.
- **Image filters:** `imgSize` and `imgType=animated` are post-filtered deterministically (emitting `x-cse-bridge-img-filtered`). Other `imgType` values (`clipart`, `face`, `lineart`, `stock`, `photo`), `imgColorType`, and `imgDominantColor` validate against Google's enums but have no backend filter.
- **No `spelling` unless SearXNG produces a correction**; it is thinner than Google's.
- **Result quality follows your configured backend.** By default it is your SearXNG's (or your Brave plan's), not Google's; if you need Google SERP parity, configure optional BYOK Serper.dev (`SEARCH_BACKEND=serper` or `SEARCH_FALLBACK=serper`). Which SearXNG engines are enabled, and whether they are being rate-limited, decides what you get. When all engines on an instance black out on page 1, `cse-bridge` detects `unresponsive_engines`, fails over across `SEARXNG_URLS` or to Brave/Serper if configured, and otherwise returns a 429/503 naming the degraded engines. Brave Search limits web pagination to 10 pages (`offset` 0..9) and returns up to 100 images per query without `offset` or `freshness` filtering; Serper.dev paginates up to 10 pages (`page` 1..10).
- **`sort` beyond `date`** is accepted and validated but has no backend to act on.
- **A site list is a filter, not an index.** Google searched its index of just those sites. The bridge asks general engines and keeps what matches, so a narrow or long list returns fewer results than your PSE did. Refinement labels, boosts and weights from the PSE are not imported.
- **Not a Google account substitute.** Nothing here talks to Google.

## License

Dual-licensed under GNU AGPL-3.0-or-later ([LICENSE](LICENSE)) and a Commercial License.

Copyright (c) 2026 Christo Bosch (Booyaka101).

Previously published MIT releases remain available under MIT. Changes on `main` and future releases are licensed under AGPL-3.0-or-later unless covered by a commercial license.

For commercial licensing inquiries, contact `cbosch101@gmail.com`.
