# Migrating from Google Custom Search JSON API

Google's Custom Search JSON API is [closed to new customers, and existing customers have until **2027-01-01**](https://developers.google.com/custom-search/v1/overview) to move. Google's own suggested successor, Vertex AI Search, is a different API with a different response shape and a paid account.

This document is the per-client recipe for pointing existing code at `cse-bridge` instead. In every case the change is **the endpoint, and nothing else**, except LangChain JS, whose tool has no endpoint to change and needs a short subclass, and PHP code still on the legacy `Google_Service_Customsearch` class.

To see which of these recipes your code needs, and where, run `npx cse-bridge@latest scan .` in your project. It lists every call site it recognises, marks the ones already repointed, and prints the change from this page under each one that isn't. It exits 1 while any call site still needs a change, so it also works as a CI check once you're done.

Assumptions below: the bridge is on `http://localhost:8080` and `CSE_BRIDGE_KEYS` is unset, so any `key` value is accepted. Substitute your own host and key as needed.

---

## Contents

- [Node — @googleapis/customsearch](#node--googleapiscustomsearch)
- [Node — googleapis (the monolithic package)](#node--googleapis-the-monolithic-package)
- [Python — google-api-python-client](#python--google-api-python-client)
- [LangChain — GoogleSearchAPIWrapper](#langchain--googlesearchapiwrapper)
- [LangChain JS (GoogleCustomSearch)](#langchain-js-googlecustomsearch)
- [Go, Java, Ruby, PHP, .NET](#go-java-ruby-php-net)
- [Raw HTTP / curl](#raw-http--curl)
- [What your `cx` becomes](#what-your-cx-becomes)
- [What happens to `pagemap`](#what-happens-to-pagemap)
- [Behaviour differences to check before you cut over](#behaviour-differences-to-check-before-you-cut-over)
- [Troubleshooting](#troubleshooting)

---

## Node — `@googleapis/customsearch`

The client takes `rootUrl` at construction. The trailing slash matches Google's own default, `https://customsearch.googleapis.com/`, though 12.0.1 works without it too.

```js
import { customsearch } from '@googleapis/customsearch';

// Before
const client = customsearch({ version: 'v1' });

// After
const client = customsearch({ version: 'v1', rootUrl: 'http://localhost:8080/' });

const res = await client.cse.list({ q: 'test', cx: 'default', auth: 'k' });
console.log(res.data.items.length);
```

Verified output against a live stack:

```
HTTP status   200
data.kind     customsearch#search
items.length  10
totalResults  20
nextPage      startIndex=11

first item:
  title        Test - Wikipedia
  link         https://en.wikipedia.org/wiki/Test
  displayLink  en.wikipedia.org
```

Errors arrive as normal `googleapis` errors, because the bridge emits Google's envelope:

```js
try {
  await client.cse.list({ q: 'test', cx: 'default', auth: 'k', start: 92 });
} catch (err) {
  err.message; // 'Request contains an invalid argument.'
  err.code;    // 400
}
```

If you set the endpoint from an environment variable, this needs no code change at all:

```js
const client = customsearch({
  version: 'v1',
  ...(process.env.CSE_ROOT_URL ? { rootUrl: process.env.CSE_ROOT_URL } : {}),
});
```

## Node — `googleapis` (the monolithic package)

Same idea, via `google.customsearch`:

```js
import { google } from 'googleapis';

const client = google.customsearch({ version: 'v1', rootUrl: 'http://localhost:8080/' });
const res = await client.cse.list({ q: 'test', cx: 'default', auth: 'k' });
```

Give `rootUrl` to the service, or to a single call as its second argument. A `rootUrl` set globally with `google.options()` doesn't reach it (googleapis 182), and requests still go to Google.

---

## Python — `google-api-python-client`

Use `client_options`, which is the documented mechanism:

> "(1) The API endpoint should be set through client_options."
> — [`googleapiclient.discovery.build`](https://googleapis.github.io/google-api-python-client/docs/epy/googleapiclient.discovery-module.html)

No trailing slash here.

```python
from google.api_core.client_options import ClientOptions
from googleapiclient.discovery import build

# Before
service = build("customsearch", "v1", developerKey=API_KEY)

# After
service = build(
    "customsearch", "v1",
    developerKey="k",
    client_options=ClientOptions(api_endpoint="http://localhost:8080"),
)

res = service.cse().list(q="test", cx="default").execute()
print(len(res["items"]))
```

Verified output:

```
kind          customsearch#search
items         10
totalResults  20
nextPage      startIndex=11

first item:
  title        Test - Wikipedia
  link         https://en.wikipedia.org/wiki/Test
  displayLink  en.wikipedia.org
```

Errors raise `HttpError` exactly as before:

```python
from googleapiclient.errors import HttpError

try:
    service.cse().list(q="test", cx="default", start=92).execute()
except HttpError as err:
    print(err.status_code)  # 400
    print(err.reason)       # Request contains an invalid argument.
```

### If you are behind an HTTP proxy

`google-api-python-client` uses `httplib2`, which raises before it ever consults `no_proxy`:

```
httplib2.error.ProxiesUnavailableError: Proxy support missing but proxy use was requested!
```

`httplib2` refuses to run whenever `HTTP_PROXY`/`HTTPS_PROXY` are set and the optional `PySocks` package is absent — the check happens before host bypass is evaluated, so adding `localhost` to `NO_PROXY` does **not** help. Either install `PySocks`, or clear the proxy variables for the process. Your bridge is on localhost; that traffic should not be proxied anyway.

```bash
env -u HTTP_PROXY -u HTTPS_PROXY python your_script.py
```

---

## LangChain — `GoogleSearchAPIWrapper`

`GoogleSearchAPIWrapper` builds its own client inside a model validator and sets `extra="forbid"`, so `client_options` cannot be passed at construction. Override the built client afterwards — one line, and the wrapper class itself is untouched:

```python
from google.api_core.client_options import ClientOptions
from googleapiclient.discovery import build
from langchain_google_community import GoogleSearchAPIWrapper

search = GoogleSearchAPIWrapper(google_api_key="k", google_cse_id="default")

# The endpoint override.
search.search_engine = build(
    "customsearch", "v1",
    developerKey="k",
    client_options=ClientOptions(api_endpoint="http://localhost:8080"),
)

search.run("test")
search.results("rust async runtime", num_results=3)
```

Everything downstream — `GoogleSearchRun`, `GoogleSearchResults`, agent toolkits that take a `GoogleSearchAPIWrapper` — works unchanged, because they all go through `search_engine`.

A tool from `load_tools(["google-search"])`, which langchain-community had until 0.4, holds its wrapper in `api_wrapper`, so the same line becomes `tools[0].api_wrapper.search_engine = build(...)`. That was checked against 0.3.31.

Verified output of `.results("rust async runtime", num_results=3)`:

```
1. The Async Ecosystem - Asynchronous Programming in Rust
   https://rust-lang.github.io/async-book/08_ecosystem/00_chapter.html
2. Fundamentals of Asynchronous Programming: Async, Await ... - Learn Rust
   https://doc.rust-lang.org/book/ch17-00-async-await.html
3. Async in depth | Tokio - An asynchronous Rust runtime
   https://tokio.rs/tokio/tutorial/async
```

`GoogleSearchAPIWrapper` reads `k` results per `.run()` call and `num_results` per `.results()` call. Both are capped at 10 by the bridge, as they are by Google.

---

## LangChain JS (`GoogleCustomSearch`)

The tool in `@langchain/community` fetches a hardcoded `https://www.googleapis.com/customsearch/v1` and takes no base URL, so subclass it and make the request yourself. The output is the same JSON array of `title`, `link` and `snippet` the tool returns:

```js
import { GoogleCustomSearch } from '@langchain/community/tools/google_custom_search';

class BridgeCustomSearch extends GoogleCustomSearch {
  async _call(input) {
    const res = await fetch(`http://localhost:8080/customsearch/v1?key=${this.apiKey}&cx=${this.googleCSEId}&q=${encodeURIComponent(input)}`);
    if (!res.ok) throw new Error(`Got ${res.status} error from custom search: ${res.statusText}`);
    const { items = [] } = await res.json();
    return JSON.stringify(items.map(({ title, link, snippet }) => ({ title, link, snippet })));
  }
}

const tools = [new BridgeCustomSearch({ apiKey: 'k', googleCSEId: 'default' })];
```

Run against the bridge with `@langchain/community` 1.1.29, `invoke('widgets')` returned 10 results.

---

## Go, Java, Ruby, PHP, .NET

All the Google client libraries take a base or root URL. The bridge cares only about the path `/customsearch/v1`, so any of these work:

**Go** (`google.golang.org/api/customsearch/v1`):

```go
svc, err := customsearch.NewService(ctx,
    option.WithAPIKey("k"),
    option.WithEndpoint("http://localhost:8080/"),
)
```

**Java** (`google-api-services-customsearch`):

```java
CustomSearchAPI cs = new CustomSearchAPI.Builder(transport, jsonFactory, null)
    .setApplicationName("app")
    .setRootUrl("http://localhost:8080/")
    .build();
```

Releases before `v1-rev20200917` call the class `Customsearch`. The builder is the same.

**Ruby** (`google-apis-customsearch_v1`):

```ruby
service = Google::Apis::CustomsearchV1::CustomSearchAPIService.new
service.root_url = 'http://localhost:8080/'
service.key = 'k'
```

**PHP** (`google/apiclient`):

```php
$client = new Google\Client();
$client->setDeveloperKey('k');
$service = new Google\Service\CustomSearchAPI($client, 'http://localhost:8080/');
```

The root URL is the service's second argument. The client's `base_path` setting never reaches it, and the legacy `Google_Service_Customsearch` class has no such argument, so move to `Google\Service\CustomSearchAPI` first.

**.NET** (`Google.Apis.CustomSearchAPI.v1`):

```csharp
var service = new CustomSearchAPIService(new BaseClientService.Initializer
{
    ApiKey = "k",
    BaseUri = "http://localhost:8080/",
});
```

Semantic Kernel's `GoogleConnector` and `GoogleTextSearch` take the same `Initializer`, so pass one with `BaseUri` set instead of the constructor that takes only an API key.

Each of these was run against the bridge once by hand, and none of them is in the test suite: google.golang.org/api v0.299.0, google-api-services-customsearch v1-rev20240821-2.0.0, google-apis-customsearch_v1 0.25.0, google/apiclient 2.20.1, Google.Apis.CustomSearchAPI.v1 1.74 and Microsoft.SemanticKernel.Plugins.Web 1.80.1-alpha. Ruby is the one that needs the trailing slash. Without it the request fails with `Invalid port number`.

---

## Raw HTTP / curl

Swap the host. Everything else is identical.

```bash
# Before
curl 'https://www.googleapis.com/customsearch/v1?key=$KEY&cx=$CX&q=widgets&num=3'

# After
curl 'http://localhost:8080/customsearch/v1?key=k&cx=default&q=widgets&num=3'
```

---

## What your `cx` becomes

Your `cx` used to identify a Programmable Search Engine in Google's control panel. Here it selects a named block in `profiles.yml`, so **you keep sending the same `cx`** and decide server-side what it means.

If your old `cx` was `012345678901234567890:abcdefghij` and it only ever searched `docs.example.com`:

```yaml
default:
  categories: [general]

"012345678901234567890:abcdefghij":
  description: Was "Docs PSE" in the Google control panel.
  categories: [general]
  sites: [docs.example.com]
```

Now the untouched client keeps sending its original `cx` and gets site-restricted results.

An unrecognised `cx` falls back to `default` rather than erroring, on the principle that a client you are migrating cannot change the `cx` it sends.

Available profile keys: `engines`, `categories`, `sites`, `exclude`, `language`, `pagemap`, `description`. All optional. `site: x` from 1.2 still works and means what Google's `site:` operator means: a path covers everything under it.

### Importing the site list

If your PSE has more than a site or two, don't retype it. Download the annotations and context files from the engine's **Overview** page in the control panel (**Download**, under **Search features**), then:

```bash
npx cse-bridge@latest import annotations.xml context.xml --cx 012345678901234567890:abcdefghij
```

That prints a profile with `sites` and `exclude` taken from the engine's own include and exclude labels. Add `--write` to append it to `profiles.yml`. Annotations it can't classify, like refinement-only or boost-only labels, are listed on stderr and left out. If the engine is set to search the entire web, its site list is a boost (mode `BOOST` in the context file), not a restriction, so only its excludes come over.

The bridge checks every result against the list, because some engines behind SearXNG ignore `site:`. Past 8 patterns it stops sending `site:` at all and relies on that check alone; responses then carry `x-cse-bridge-site-mode: filter-only`. The README's [Bringing your PSE over](../README.md#bringing-your-pse-over) has the details and the measured numbers.

---

## What happens to `pagemap`

Google attached an `item.pagemap` to most results: the structured data it had scraped from the page, plus a few things its own index added. Code like this is the single most common thing that breaks on migration.

```python
img = item.get("pagemap", {}).get("cse_thumbnail", [{}])[0].get("src")
```

SearXNG does not extract structured data, so out of the box `pagemap` is absent. From v1.2.0 the bridge can rebuild it by fetching the result pages itself:

```bash
CSE_BRIDGE_PAGEMAP=on cse-bridge
```

Per `cx`, which overrides the environment in both directions:

```yaml
shop:
  categories: [general]
  pagemap: true
```

### What you can rely on

- **`metatags`.** One object, keys exactly as the page wrote them, the same convention Google used: `og:title` and `twitter:card` keep their case, a bare `name="description"` is lowercased. If you read `metatags[0]["og:image"]`, that keeps working for any page that publishes the tag.
- **`cse_image` and `cse_thumbnail`** as `[{"src": ...}]`, derived from `og:image`, or its `og:image:secure_url`, `twitter:image` and `twitter:image:src` fallbacks. A thumbnail-only client migrates cleanly.
- **schema.org DataObjects** keyed by lowercased type (`product`, `recipe`, `newsarticle`, `qapage`, ...) from JSON-LD and from microdata, with attribute names lowercased, as on Google. `@graph` nodes are walked, so a single JSON-LD block can produce several objects.
- **A literal `<PageMap>` block**, if the site publishes one. That was Google's own markup for site owners and it still means what it meant.
- **Absence is honest.** When nothing parses, the `pagemap` key is not there at all. Guard with `item.get("pagemap")` and you will never see an empty object pretending to be data.

### What you cannot

- **Objects Google synthesized.** Some DataObjects existed because Google's index built them, not because the page published anything. Nothing can recover those from the page, and the bridge does not guess.
- **`cse_thumbnail` `width` and `height`.** Those described the crop in Google's thumbnail cache, which does not exist here. Only `src` is emitted. Code that positions an `<img>` from those numbers needs its own sizing.
- **Every result having one.** Up to 10 pages are fetched per request, 4 at a time, each with a 3 second deadline and a 9 second deadline for the whole pass. A page that is slow, blocks the fetch, or is not HTML leaves that item bare. The search itself still returns 200, so treat a missing `pagemap` as normal, not as an error.
- **Byte-equality with what Google sent you.** Pages change, and the bridge reads the page now rather than whatever Google's crawler saw months ago.
- **Anything below `</head>`.** Reading stops there, so markup that only appears in the page body is not seen.
- **Pages that bury their tags behind a megabyte of script.** The read is capped at 512 KB, and a handful of large sites put that much inline JavaScript above their `og:` tags. Those items come back nearly empty.

### Before you turn it on

It makes every search fan out into up to ten more HTTP requests to third-party sites, from your server, with `User-Agent: cse-bridge`. That is a different traffic profile than a bridge that only talks to your SearXNG. Pages are cached for an hour, so repeated queries are cheap, and the first request for a query gets slower by roughly the slowest page in the batch.

The fetcher refuses loopback, RFC1918, link-local and CGNAT addresses, and `.internal`/`.local` names, since the URLs come from a search backend rather than from you. `CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE=on` lifts that if you are indexing an intranet.

---

## Behaviour differences to check before you cut over

Go through this list against your own code — these are the places a drop-in swap can still surprise you.

| Area | Google | cse-bridge | Does it matter to you? |
| --- | --- | --- | --- |
| `totalResults` | Estimated web-wide total, often millions | Lower bound of what was actually retrieved; grows as you page | If you **display** it, the number gets much smaller. If you **loop** on it, you are fine. |
| `num > 10` | 400 error | Clamped to 10 | Strictly friendlier. |
| `start > 91` | 400 error | 400 error, identical envelope | No change. |
| `start=0` | Undocumented, but Semantic Kernel's Google connector sends it for the first page | Read as `start=1` (v1.4.0+) | Negative values are still a 400. |
| Max results | 100 per query | 100 per query | No change. |
| `pagemap` | Present for many results | Off by default; reconstructed from the page when enabled (v1.2.0+) | See [What happens to `pagemap`](#what-happens-to-pagemap) before you rely on it. |
| `searchType=image` | Supported | Supported (v1.1.0+) | `link` is the image, `image.contextLink` the page, as on Google. `imgSize`/`imgType`/`imgColorType`/`imgDominantColor` validate against Google's enums but do not filter — SearXNG has no backend for them. `image.thumbnailWidth`/`thumbnailHeight` are omitted. |
| `spelling` | Google's corrections | Only when SearXNG emits one | Thinner. |
| `sort` | Several sort expressions | Only `date` / `date:a` / `date:d` act | Others are accepted, then ignored. |
| Rate limits | 100 free queries/day, then paid | Whatever your SearXNG instances (`SEARXNG_URLS`) and upstream engines tolerate, plus optional `BRAVE_API_KEY` fallback (`SEARCH_FALLBACK=brave`) or direct mode (`SEARCH_BACKEND=brave`) | You control capacity and fallback. |
| Site-restricted `cx` | Searched Google's index of just those sites | Asks general engines, keeps only on-list results (v1.3.0+) | A narrow or long site list returns fewer results than it did on Google. |
| `/customsearch/v1/siterestrict` | Shut down in January 2025 | Served, same as `/customsearch/v1` (v1.4.0+) | Code still calling `cse.siterestrict.list` works again after the usual repoint. |
| `promotions`, `context` | Present for some PSEs | Absent | Rarely used. |

### Two shapes to verify in your own code

**`items` is absent, not empty, on zero results** — same as Google. If your code does `for item in res["items"]` without a guard, it already had this bug against Google; it will still have it here.

```python
for item in res.get("items", []):
    ...
```

**Pagination should follow `queries.nextPage`** rather than doing arithmetic, since `nextPage` is omitted on the last page and when the next index would exceed 91:

```python
start = 1
while start:
    res = service.cse().list(q=query, cx=cx, start=start).execute()
    for item in res.get("items", []):
        handle(item)
    nxt = res.get("queries", {}).get("nextPage")
    start = nxt[0]["startIndex"] if nxt else None
```

---

## Troubleshooting

**`503` with "returned HTML, not JSON"**

SearXNG serves JSON only when it is enabled. In `settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

Then restart SearXNG. Confirm with `curl 'http://localhost:8080/healthz?deep=1'`.

**`503` with "is unreachable"**

`SEARXNG_URL` is wrong or the instance is down. Inside Docker Compose the bridge reaches SearXNG at its **service name** (`http://searxng:8080`), not `localhost`.

**`503` with "refused the request (HTTP 403)"**

SearXNG's limiter or bot detection is blocking the bridge. Set `limiter: false` in `settings.yml` for a private instance, or allow-list the bridge.

**`429` with `RESOURCE_EXHAUSTED`**

Your SearXNG is rate limiting, or every engine on it blacked out (`results: []` with non-empty `unresponsive_engines`). Check the `x-cse-bridge-degraded-engines` response header or query SearXNG directly:

```bash
curl 'http://localhost:8888/search?q=test&format=json' | jq .unresponsive_engines
```

You will often see entries like `["brave", "Suspended: too many requests"]`. Add backup instances via `SEARXNG_URLS`, set `SEARCH_FALLBACK=brave` with `BRAVE_API_KEY`, enable more engines, or slow down.

**`403` "The request is missing a valid API key."**

`CSE_BRIDGE_KEYS` is set and your client sent no `key`. Either send one of the listed keys, or unset the variable to disable key checking.

**`400` "API key not valid."**

`CSE_BRIDGE_KEYS` is set and the `key` sent is not in the list.

**Pages overlap**

You have `CSE_BRIDGE_CACHE_TTL_MS=0`, or you paged more slowly than the TTL. A live SearXNG reorders results between calls; the bridge holds a stable result set per query for the TTL so pages stay disjoint. Raise `CSE_BRIDGE_CACHE_TTL_MS` if your paging is slow.

**Results are thin or low quality**

That is your SearXNG's engine configuration, not the bridge. Compare directly:

```bash
curl 'http://localhost:8888/search?q=your+query&format=json' | jq '.results | length'
```
