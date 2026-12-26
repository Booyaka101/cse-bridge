# Changelog

All notable changes to cse-bridge. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [1.6.1] - 2026-12-26

### Changed

- Dual-licensed under GNU AGPL-3.0-or-later and a Commercial License, with author metadata updated in `package.json` (#26). Earlier MIT-licensed releases remain MIT.
- Updated lockfile devDependencies via Dependabot (#27): `@types/node` (`26.6.11` -> `26.6.12`) and `typescript` (`7.0.2` -> `7.1.2`), and synced the root `package-lock.json` license field to `AGPL-3.0-or-later`.
- Upgraded `README.md` to the Booyaka Instrument kit with animated SVG assets and `.github/workflows/readme-telemetry.yml`, and refreshed live telemetry SVGs.

### Fixed

- Updated `VERSION` in `src/server.ts` (and the CLI version assertion in `test/failover-brave.test.ts`) to match `package.json` (`1.6.1`).
- Updated `org.opencontainers.image.licenses` in `Dockerfile` from `MIT` to `AGPL-3.0-or-later` to match the dual license.

## [1.6.0] - 2026-12-19

### Added

- **Google `?fields=` partial-response support (`src/fields.ts`).** Parses and validates Google's documented partial-response grammar: comma-separated selectors (`kind,items`), slash paths (`searchInformation/totalResults`, `queries/request/searchTerms`), nested parenthesized sub-selectors on objects and arrays (`items(title,link,image(width,height))`, `queries(request(searchTerms))`), and `*` wildcards. Rejects malformed masks (unbalanced parentheses, empty or trailing commas/slashes, illegal tokens) with Google's 400 `INVALID_ARGUMENT` envelope. Projects responses recursively without inventing `null`s, omits nested objects and array items that project empty, skips outbound `pagemap` page fetches whenever `fieldsNeedsPagemap()` is false, and stays outside the backend result-set cache key so different masks share cached results. When `fields` is omitted, SearXNG responses remain byte-identical to 1.5.0.
- **Optional Serper.dev Google-index BYOK backend (`src/serper.ts`).** Configure `SERPER_API_KEY` (and optional `SERPER_BASE_URL`, defaulting to `https://google.serper.dev`) with `SEARCH_BACKEND=serper` or `SEARCH_FALLBACK=serper`. Calls `POST /search` and `POST /images` with `X-API-KEY`, maps `dateRestrict` to `tbs` (`qdr:d|w|m|y`), `gl`, `hl`, `organic[]`, and `images[]`, and passes real `thumbnailWidth` and `thumbnailHeight` through `mapImageItem` when Serper supplies them. Emits `x-cse-bridge-backend: serper`, pins cached result-set pagination to Serper on failover, exposes Serper status on `/healthz`, redacts API keys and URL credentials on all error paths, and fails fast at startup with `ConfigError` when `SERPER_API_KEY` is missing.
- **Deterministic `imgSize` and `imgType=animated` post-filtering (`src/map.ts`).** Filters image candidates against Google's size bands (`icon`: <= 128, `small`: <= 400, `medium`: 401..800, `large`: 801..1600, `xlarge`: 1601..2400, `xxlarge`: 2401..4096, `huge`: > 4096 on `max(width, height)`), dropping unsized candidates when sized matches survive and keeping unsized candidates as a fallback when no sized results survive. For `imgType=animated`, appends a `filetype:gif` hint when `fileType` is unset and keeps results with `image/gif`, `.gif` URLs, or animated `.webp` indicators. Emits `x-cse-bridge-img-filtered: <count>` whenever candidates are filtered out.

### Changed

- Extracted shared BYOK HTTP and mapping helpers (`ApiBackendClient`, `fetchBackendJson`, `normalizeCountryCode`, `assertJsonObject`, `buildWebResult`, `redactSecret`) into `src/http.ts`, reused by both `src/brave.ts` and `src/serper.ts`.
- Generalized `SearxngClient` BYOK primary/fallback handling to support both Brave and Serper cleanly, and updated `bin/cse-bridge.js` `--help`, startup banner, and `docker-compose.yml` to expose `SERPER_API_KEY` and `SERPER_BASE_URL`.

## [1.5.0] - 2026-12-05

### Added

- **Multi-URL SearXNG failover (`SEARXNG_URLS`) and cooldown tracking.** Pass a comma-separated list of `http://` or `https://` URLs to `SEARXNG_URLS` (falling back to `SEARXNG_URL` when unset). Failing or degraded instances enter a 30-second cooldown so subsequent requests route straight to healthy backends, and recover automatically when the cooldown expires. `/healthz` stays healthy while at least one pool member responds.
- **`unresponsive_engines` blackout detection.** When page 1 from SearXNG returns `results: []` with non-empty `unresponsive_engines`, `cse-bridge` treats that instance as degraded instead of returning a misleading HTTP 200 empty search result. It fails over to the next SearXNG instance or Brave fallback, or throws a Google-envelope `429` (`RESOURCE_EXHAUSTED`) or `503` (`UNAVAILABLE`) naming the suspended engines. Partial results (`results.length > 0` with `unresponsive_engines`) still return 200, and genuine zero-result queries (`unresponsive_engines: []`) stay 200 without `items`.
- **Optional Brave Search BYOK backend (`src/brave.ts`).** Configure `BRAVE_API_KEY` with `SEARCH_BACKEND=brave` (primary) or `SEARCH_FALLBACK=brave` (fallback) to query Brave's `/res/v1/web/search` and `/res/v1/images/search` endpoints via `X-Subscription-Token`. Translates query, `gl` country, `lr`/`hl` language, `safesearch` (`off`/`moderate`/`strict` on web, `off`/`strict` on images), and `dateRestrict` freshness (`pd`/`pw`/`pm`/`py`), decodes HTML entities in Brave titles/snippets, and maps into `SearxngResult[]` so `map.ts`, site post-filtering, and `pagemap.ts` work identically. Startup fails fast with `ConfigError` when Brave mode or fallback is enabled without `BRAVE_API_KEY`.
- **Diagnostic response headers.** `x-cse-bridge-backend` and sanitized, length-bounded `x-cse-bridge-degraded-engines` are emitted when failover, Brave serving, or upstream engine degradation occurs (URL credentials are stripped from headers and error messages).
- **`orTerms`, `hq`, and `gl` parameter support in `src/params.ts`.** Multi-word `orTerms` joins terms (including quoted phrases) as `(a OR b)`, `hq` appends additional query terms, and `gl` passes country context to Brave Search.

### Changed

- `SearxngClient` accepts `baseUrls`, `cooldownMs`, `searchBackend`, `searchFallback`, and `braveClient`, and exports `parseUnresponsiveEngines`, `formatDegradedEngines`, and `formatDegradedHeader`. `searchPage()` fails over across `baseUrls`, and `fetchWindow()` pins a query's cached result set to the winning SearXNG URL or Brave backend so follow-up pages stay disjoint even across cooldown expiries.
- `ApiError` accepts optional diagnostic `headers` forwarded on error responses such as `429` blackouts.
- Updated `bin/cse-bridge.js` `--help`, startup banner, and `docker-compose.yml` to expose `SEARXNG_URLS`, `BRAVE_API_KEY`, `SEARCH_BACKEND`, and `SEARCH_FALLBACK`.

## [1.4.0] - 2026-09-27

### Added

- **`cse-bridge scan [path...] [--json] [--bridge-url URL]`** lists the places a codebase calls Google's Custom Search JSON API. It recognises the Node (`@googleapis/customsearch` and `googleapis`), Python (`google-api-python-client`), LangChain (`GoogleSearchAPIWrapper`, `load_tools(["google-search"])` and the JS `GoogleCustomSearch` tool), Go, Java, Ruby, PHP and .NET clients, Semantic Kernel's `GoogleConnector` and `GoogleTextSearch`, plus raw `googleapis.com/customsearch/v1` URLs. Each call site is `needs-change`, printed with the one-line fix from the migration guide, or `repointed` if that guide's override is in the call or within 5 lines of it. A page embedding Google's search widget is `out-of-scope`, since the bridge serves only the JSON API, and doesn't affect the exit code. Exits 1 while any call site needs a change and 2 for bad arguments or a missing path, so it can gate CI. `--json` gives `{version, root, findings, summary}` with forward-slash paths.
- The fixes follow `--bridge-url` (default `http://localhost:8080`) with the trailing slash each client wants: `rootUrl`, `WithEndpoint`, `setRootUrl`, `root_url`, PHP's root URL argument and .NET's `BaseUri` get one, `api_endpoint` gets none, whatever the URL was typed with.
- A LangChain JS recipe in the migration guide. `GoogleCustomSearch` fetches a hardcoded Google URL, so the recipe is a subclass whose `_call` asks the bridge. And a .NET recipe, which also covers Semantic Kernel's Google connector.
- `GET /customsearch/v1/siterestrict` answers like `/customsearch/v1`. Google shut its Site Restricted JSON API down on 8 January 2025, so code still calling `cse.siterestrict.list` (2 of the 22 repositories below, and LangChain's `siterestrict=True`) works again once its client is repointed like any other.

### Changed

- `cse-bridge import` now parses its arguments with Node's `util.parseArgs`, as `scan` does. `--` ends the options, and a bad option gets Node's wording (`Unknown option '--frob'`, `Option '--cx' argument is ambiguous`) instead of the old message. Exit codes are unchanged.
- `start=0` is read as the first page instead of a 400, because Semantic Kernel's Google connector sends it. Below 0 is still a 400.
- The 404 for an unknown path names every path the bridge serves.

### Fixed

- The migration guide's PHP recipe set the client's `base_path`, which `Google\Service\CustomSearchAPI` ignores, so requests still went to Google. The root URL is the service's second argument: `new Google\Service\CustomSearchAPI($client, 'http://localhost:8080/')`.
- The guide's Java recipe named the class `Customsearch`, which is only right before `v1-rev20200917-1.31.0`. Current releases call it `CustomSearchAPI`.
- The guide now says that a `rootUrl` given to `google.options()` does not reach the customsearch service, and how to repoint a tool from LangChain's `load_tools(["google-search"])`.

### Notes

- Client rules only run on their own language's files, so PHP's `CustomSearchAPI` class does not match the Java client of the same name. In Markdown only fenced code blocks are scanned, each on its own and by its fence tag, so a "before" snippet does not count as repointed because the "after" snippet sits under it. For the same reason each override belongs to one call site: the call it's written in, else the call that uses the variable it's assigned to, else the nearest call above it within 5 lines, else the nearest below. So a client built right after a repointed one still needs a change. An override in a trailing comment, on a line naming a `googleapis.com` host other than in an OAuth scope, or inside some other call, such as `google.options()` or another Google client's constructor, doesn't count, even when that call sits next to the Custom Search one in the same object or list, and nor does one assigned to a variable that only something other than a call site uses.
- A line that starts with a comment marker is neither a call site nor an override. Code after a leading `/* ... */` on the same line still counts, as does a PHP `#[` attribute, a Ruby `#{` and, in a file of no known language, a C preprocessor line such as `#define`. An import on its own (`require 'google/apis/customsearch_v1'`, a Go or Java type import) is reported only when no code in the scan constructs that client, since most files importing a client only use its types. A Markdown example doesn't count as constructing one.
- The OpenSearch template every response carries in `url.template` (`https://www.googleapis.com/customsearch/v1?q={searchTerms}...`), the bridge's own included, is not a call site, so recorded responses and test fixtures stay quiet.
- In a git repository the scan reads what `git ls-files` lists, tracked or untracked, so whatever `.gitignore` excludes is skipped. A directory named on the command line is scanned even when it's ignored. `node_modules`, `.git`, `vendor`, `dist`, `build`, `target`, `coverage`, `.next`, `.nuxt`, `.venv`, `venv`, `site-packages`, `__pycache__`, `.tox` and `.nox` are skipped at any depth, and so is any directory holding a `pyvenv.cfg`, whatever it is called, along with files with a NUL byte in their first 8 KB and files over 2 MB (with a warning if it's source code). UTF-16 files with a byte order mark are read. Symlinks are followed, and each real directory is visited once, so a link loop terminates. A Jupyter notebook, nbformat 3 or 4, is read by its code cells, minified or not, so its comments and multi-line calls read as they do in a `.py` file, and its Markdown cells and outputs are left out.
- Tried on 22 public repositories that use the API or the widget: 24 call sites (20 through a client library, 4 raw URLs) and 345 widget embeds reported, each one real, and a manual grep of the same trees found no call site it missed. Without the comment, import and class-statement handling above, the rules report 10 more there, all false: type-only imports, a commented-out constructor and two vendored classes named `GoogleSearchAPIWrapper`.

## [1.3.0] - 2026-09-23

### Added

- **Site lists on a profile.** `sites:` and `exclude:` take a list (or a single string) of Programmable Search Engine URL patterns: a bare host covers the host and its subdomains, `*.example.com` means the same, `host/path/*` is everything under that path, a pattern with no star is that one page. Hosts are matched case-insensitively and IDNs as punycode; a scheme in the pattern is ignored, and a trailing dot on the host or the case of a `%xx` escape makes no difference. Excludes win. A pattern the bridge cannot enforce (a port, a `#`, a backslash, a star in the middle of a host) stops startup with the profile and entry named.
- **Results are post-filtered against the list.** Every result is checked before it is de-duplicated, paged or counted, so pagination and `totalResults` only ever see on-list results. This is needed because SearXNG hands `site:` to each engine and not all of them honour it: with a three-site profile and 20 queries, SearXNG's bing engine returned 193 of 196 results from other sites. Through 1.3.0 the same run returns none, and only 3 results in all, which is why a site-restricted cx wants engines that honour `site:`.
- Up to 8 patterns (`MAX_SITE_OPERATORS`) also go to the backend as `(site:a OR site:b ...)`. Past that no `site:` is sent, the post-filter alone enforces the list, and the response carries `x-cse-bridge-site-mode: filter-only`.
- `x-cse-bridge-off-list` on every site-restricted response: how many distinct backend results the post-filter dropped for that query, so an engine that ignores `site:` is visible instead of just returning short pages. `x-cse-bridge-off-list-engines` gives the same drops per engine (`bing=9, qwant=1`); a result several engines returned counts for each.
- **`cse-bridge import <annotations.xml> [context.xml] --cx NAME [--write]`** turns the files Google lets you download for a PSE into a profile. The context file's BackgroundLabels decide what is an include (mode `FILTER`) and what is an exclude (mode `ELIMINATE`); without it, `_include_`, `_exclude_`, Google's generated `_cse_<id>` / `_cse_exclude_<id>` and any label containing `exclude` are recognised. Prints the YAML, or with `--write` appends it to `PROFILES_FILE`, refusing a cx that is already there or a result the bridge would not load. Annotations with no include or exclude label are reported with their line number and skipped, and over Google's 5,000-annotation limit it warns and imports everything. An engine set to search the entire web has its site label in mode `BOOST`; since the bridge cannot boost, only that engine's excludes are imported, and with none it says there is nothing to import. The files can be UTF-8 or UTF-16 (what Notepad writes when you save as "Unicode"), and `--write` keeps the target file's line endings.

### Fixed

- **`siteSearchFilter=e` escaped the cx.** On a profile with `site:`, `siteSearch=x&siteSearchFilter=e` replaced the profile's restriction with `-site:x`, so the query searched the whole web minus one site. The exclusion is now added on top of the profile's list.
- A client `siteSearch` include used to replace the profile's `site:` outright. It is now the one `site:` term sent to the backend, but results must still pass the profile, so a client can narrow a cx but not widen it.
- `profiles.yml` could not use an old-style `cx` containing a colon (`012345678901234567890:abcdefghij`) as a key, quoted or not, so the example in the migration guide failed at startup. Both forms load now.

### Notes

- `site:` keeps its 1.2 meaning, the `site:` operator's: `site: docs.python.org/3` covers everything under `/3`, and `site: https://example.com/` is the whole host. The new `sites:` key uses PSE patterns, where a path with no star is one page. `siteSearch` also keeps the operator meaning, and one the bridge can't check results against (a port, a `#`) is a 400 rather than an empty page. A `site:` value the bridge cannot enforce, which 1.2 passed straight to the backend, now stops startup instead.
- The post-filter can cost backend calls. When an engine ignores `site:`, or a list is too long to send, the bridge keeps asking for pages until it has enough on-list results, up to 12 per request. A client `siteSearch` that cannot overlap the profile's list is answered empty without asking the backend.
- `profiles.yml` saved as UTF-8 with a byte order mark (Notepad's "UTF-8 with BOM") now loads.
- A cx with a site list now shares no cache entry with any other: the list is part of the result-set cache key, since past 8 patterns two profiles send the same backend query.
- `cse-bridge` with an unknown positional argument now exits 2 with "unknown command" rather than starting the server.
- `Profile.site` is kept, as the first entry of `sites`, for code that imports the profile loader. `buildQueryString` still accepts the single string it took in 1.2.

## [1.2.0] - 2026-09-13

### Added

- **Opt-in `pagemap` reconstruction.** Set `CSE_BRIDGE_PAGEMAP=on` (or `pagemap: true` on a profile, which wins over the environment) and the bridge fetches the result pages themselves and rebuilds a Google-shaped `pagemap` on each item: a `metatags` object from `<meta name|property>` with the key exactly as the page wrote it (`og:title` stays `og:title`, bare `name` attributes are lowercased, as Google does), DataObjects named after the lowercased schema.org type from `application/ld+json` and from microdata `itemtype`, `cse_image` and `cse_thumbnail` as `[{src}]` derived from the first usable of `og:image`, `og:image:secure_url`, `twitter:image` and `twitter:image:src`, and any literal `<PageMap>` block the page publishes. **The key is omitted entirely when nothing parsed**, never an empty object, and no field is ever invented, in particular not `cse_thumbnail` width and height.
- Guardrails on that fetching, all in `src/pagemap.ts`: at most `CSE_BRIDGE_PAGEMAP_MAX` pages per request (default 10, and results that share a page share one fetch), 4 at a time, `CSE_BRIDGE_PAGEMAP_TIMEOUT_MS` per URL (default 3000) plus a whole-pass budget (`CSE_BRIDGE_PAGEMAP_BUDGET_MS`, default 3x the per-URL timeout) so a slow page cannot stall the response, at most 2 redirects, non-HTML content types rejected, a 512 KB body cap that stops reading at `</head>`, and an in-memory LRU keyed by URL with `CSE_BRIDGE_PAGEMAP_TTL_MS` (default 1h). A page that fails, times out or is not reached inside the budget leaves that item bare; the search still returns 200.
- Result pages are third-party URLs, so pagemap refuses loopback, RFC1918, link-local, CGNAT and `.internal`/`.local` hosts. `CSE_BRIDGE_PAGEMAP_ALLOW_PRIVATE=on` lifts that for an intranet index.
- The head reader honours a `<meta charset>` the document declares when the response carries no charset of its own, so a windows-1252 page comes back as `Café` rather than replacement characters. Tag scanning respects quoted attribute values, so a `>` inside `content="if a > b"` does not end the tag early.
- `/healthz` now reports `pagemap: { enabled, maxUrls, cachedPages }`, and the startup banner shows whether pagemap is on.

### Notes

- **Off by default, and byte-identical to 1.1.0 when off.** Verified by running the same seven request shapes against the same fixed backend on both versions and diffing the output.
- What the bridge reconstructs comes from the page, not from Google's index. DataObjects that only existed because Google built them, and `cse_thumbnail` crop dimensions, will not match. See the Limitations section in the README.
- Internal: the expiry-and-size trim shared by the query result-set cache and the new page cache now lives in `src/cache.ts`. No behaviour change, and the byte-identical comparison above was re-run after the extraction.
- The bridge takes Google's documented caps (50 attributes per DataObject, 1024 characters per value) but not its meta-tag exclusion list: Google documents that it drops `description`, yet the live JSON API returns it, so the bridge keeps it. A value over 1024 characters is dropped rather than truncated.

## [1.1.0] - 2026-08-06

### Added

- **`searchType=image`.** Image clients now migrate with the same one-line base-URL change web clients already get. The bridge switches the backend query to SearXNG's `images` category and maps its image results into Google's exact item shape: `link` is the image file itself (`img_src`), `image.contextLink` is the page it was found on, `image.thumbnailLink` comes from `thumbnail_src`, `image.width`/`image.height` are parsed from the human-readable `resolution` ("1920 x 1080"), `image.byteSize` from `filesize` ("412 KB", 1 KB = 1024), and `mime`/`fileFormat` from `img_format` (`jpg` → `image/jpeg`). Any of these an engine does not report is **omitted, never guessed** — including `image.thumbnailWidth`/`thumbnailHeight`, which SearXNG never reports. A result with no image URL is dropped entirely rather than emitted with a page URL as `link`. `searchType` round-trips through `queries.request[0]`, as on Google, and `image` is the only accepted value — anything else gets Google's `INVALID_ARGUMENT` envelope.
- **`imgSize`, `imgType`, `imgColorType`, `imgDominantColor`** are validated against Google's exact enums (out-of-enum values get Google's 400, because Google rejects them too) and then accepted for compatibility. SearXNG has no size/type/color parameters to map them onto, so they do not filter — the same documented posture as `sort` expressions beyond `date`.
- `searchType=image` **supersedes the profile's `categories`** rather than merging with them: a `cx` pinned to `categories: [news]` cannot also be an image engine. The profile's `site:` restriction, language and engines still apply.

### Fixed

- **Gallery de-dupe.** Result de-duplication keyed on the result's `url` — but for image results `url` is the *page* the image sits on, so ten images from one gallery collapsed into one item. De-duplication now keys on `img_src` when present, falling back to `url` for web results.

### Notes

- Image and web result sets for the same query occupy separate cache entries (the cache key already included `categories`), so alternating between `searchType=image` and web search never leaks results across.

## [1.0.2] - 2026-08-03

- Docs only. The npm README now shows the reader-facing "Further reading and feedback" section instead of the maintainer-facing distribution notes; `package-lock.json` re-synced with the package version.

## [1.0.1] - 2026-08-03

- `docker-compose.yml` referenced `ghcr.io/Booyaka101/...` (mixed case); Docker rejects non-lowercase image names, so `docker compose up` failed on a clean clone. Image name lowercased.

## [1.0.0] - 2026-08-03

- Initial release: Google `customsearch/v1` wire format on top of a self-hosted SearXNG. All 15 web-search CSE parameters, Google's error envelopes, honest lower-bound `totalResults`, stable pagination via a per-query result-set cache, `cx` profiles, optional key auth, Docker Compose stack.
