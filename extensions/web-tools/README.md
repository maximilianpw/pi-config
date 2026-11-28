# web-tools

Pi extension that registers `webfetch` for fetching a public URL as Markdown,
text, raw HTML, or an inline raster image, and `websearch` for searching the
web. Other external integrations belong behind Executor; search is the
exception because its providers need no credentials and it is used constantly.

## `webfetch`

Parameters:

- `url` — required
- `format` — optional: `markdown`, `text`, `html`
- `timeout` — optional timeout in seconds, clamped to `1..120`

Current defaults:

- `defaultFormat`: `markdown`
- `timeoutSeconds`: `30`
- `maxResponseBytes`: `5 MB`
- `blockPrivateHosts`: `true`
- `maxRedirects`: `5`
- `fallbackUserAgent`: `opencode`

Behavior notes:

- only `http://` and `https://` URLs are supported
- URL userinfo credentials are rejected and redacted in diagnostics
- private, local, reserved, and multicast addresses are blocked by default
- DNS preflight failures are rejected instead of falling through to the request
- raster images (`png`, `jpeg`, `gif`, `webp`) are returned inline
- HTML is converted to Markdown or text when requested
- binary content is rejected
- Cloudflare challenge responses retry with the fallback user agent

The defaults are internal and not exposed through Pi settings. Callers can
override `format` and `timeout` per request.

## `websearch`

Parameters:

- `query` — required; a search query, or a one-sentence goal when
  `keywords` are given
- `keywords` — optional 1–3 short keyword queries; Parallel searches them
  alongside the goal, Exa ignores them

It follows OpenCode's `websearch` in random-provider mode:

- providers are Exa (`https://mcp.exa.ai/mcp`) and Parallel
  (`https://search.parallel.ai/mcp`), called with one `tools/call` JSON-RPC
  request each; both work without a key
- `EXA_API_KEY` or `PARALLEL_API_KEY`, when set, raises that provider's limits
- each session picks one provider at random and keeps it
- each session also gets a random ID, sent to Parallel as `session_id`;
  Parallel counts keyless limits per conversation with it, and it is not
  Pi's own session ID
- HTTP 429, or a tool error that says it is rate limited, rests that provider
  for its `Retry-After` time (one minute by default) and the search moves to
  the other; rest periods last for the Pi process
- HTTP 402 (quota), 403 (refused, such as a Cloudflare block), and 5xx rest
  the provider for one minute and move the search the same way
- when every provider fails or is resting, the error lists each provider's
  failure and when to try again
- other failures, such as a bad key (401), are reported as errors without
  switching, never as empty results
- results are Markdown: a linked `##` heading per result, publish date, and
  excerpts; Exa returns 8 results and Parallel about 10
- each excerpt is cut to 1,000 characters at a word boundary and marked with
  `…`, so a search costs about 11k characters instead of 20–25k; use
  `webfetch` to read a result in full
- requests time out after 25s and responses are capped at 256 KB

There is no prompt before searching, and search queries are sent to the
chosen provider.

## Source of truth

- extension entry: `extensions/web-tools/index.ts`
- settings/defaults: `extensions/web-tools/settings.ts`
- Pi adapters: `extensions/web-tools/webfetch.ts`, `extensions/web-tools/websearch.ts`
- fetch service: `extensions/web-tools/fetch-page.ts`
- public-web boundary: `extensions/web-tools/network.ts`
- search providers and MCP call: `extensions/web-tools/search-providers.ts`
- provider choice and rate-limit rests: `extensions/web-tools/search-router.ts`
