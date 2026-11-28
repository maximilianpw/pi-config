import test from "node:test";
import assert from "node:assert/strict";
import {
	exaSearchProvider,
	parallelSearchProvider,
	parseExaResults,
	parseMcpResponse,
	restMillis,
	SEARCH_PROVIDERS,
	type SearchRequestContext,
} from "../search-providers.ts";
import { WebSearchRouter } from "../search-router.ts";
import {
	createWebSearchTool,
	formatSearchResults,
	NO_SEARCH_RESULTS,
	SEARCH_MAX_EXCERPT_CHARACTERS,
	truncateExcerpt,
} from "../websearch.ts";

interface Recorded {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: { params: { name: string; arguments: Record<string, unknown> } };
}

const EXA_TEXT = [
	"Title: Pi Coding Agent\nURL: https://pi.dev/\nPublished: 2026-11-01T00:00:00.000Z\nAuthor: N/A\nHighlights:\nPi is a minimal agent harness.",
	"Title: N/A\nURL: https://example.com/untitled\nPublished: N/A\nText: Second result.",
	"Title: Missing URL\nHighlights:\nDropped.",
].join("\n\n---\n\n");

function exaResponse(text = EXA_TEXT): Response {
	const message = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
	return new Response(`event: message\ndata: ${message}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

function parallelResponse(): Response {
	return Response.json({
		jsonrpc: "2.0",
		id: 1,
		result: {
			content: [{ type: "text", text: "{}" }],
			structuredContent: {
				search_id: "s",
				session_id: "x",
				results: [
					{ url: "https://bun.sh/", title: "Bun", publish_date: null, excerpts: ["Fast runtime.", "Bundler too."] },
					{ url: "https://example.com/", title: null, excerpts: [] },
				],
			},
		},
	});
}

function fakeFetch(respond: (url: URL) => Response) {
	const calls: Recorded[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({
			url: url.toString(),
			headers: init?.headers as Record<string, string>,
			body: JSON.parse(String(init?.body)),
		});
		return respond(url);
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

function request(query: string, keywords: readonly string[] = []) {
	return { query, keywords, sessionId: "session-1" };
}

function context(fetch: typeof globalThis.fetch, overrides: Partial<SearchRequestContext> = {}): SearchRequestContext {
	return { fetch, signal: new AbortController().signal, env: {}, now: () => 0, ...overrides };
}

const byHost = (responses: Record<string, () => Response>) => (url: URL) => {
	const respond = responses[url.hostname];
	assert.ok(respond, `unexpected host ${url.hostname}`);
	return respond();
};

test("Exa results are parsed from the server-sent-events body, and the key goes in the URL", async () => {
	const { fetch, calls } = fakeFetch(() => exaResponse());
	const result = await exaSearchProvider.search(request("pi agent"), context(fetch, { env: { EXA_API_KEY: "exa-key" } }));

	assert.deepEqual(result, {
		_tag: "ok",
		value: [
			{
				url: "https://pi.dev/",
				title: "Pi Coding Agent",
				content: "Pi is a minimal agent harness.",
				published: Date.parse("2026-11-01T00:00:00.000Z"),
			},
			{ url: "https://example.com/untitled", content: "Second result." },
		],
	});
	assert.equal(new URL(calls[0]!.url).searchParams.get("exaApiKey"), "exa-key");
	assert.deepEqual(calls[0]!.body.params, { name: "web_search_exa", arguments: { query: "pi agent", numResults: 8 } });
});

test("Parallel results come from structuredContent, and the key is a bearer token", async () => {
	const { fetch, calls } = fakeFetch(() => parallelResponse());
	const result = await parallelSearchProvider.search(request("bun"), context(fetch, { env: { PARALLEL_API_KEY: "par-key" } }));

	assert.deepEqual(result, {
		_tag: "ok",
		value: [
			{ url: "https://bun.sh/", title: "Bun", content: "Fast runtime.\n\nBundler too." },
			{ url: "https://example.com/" },
		],
	});
	assert.equal(calls[0]!.headers.authorization, "Bearer par-key");
	assert.deepEqual(calls[0]!.body.params.arguments, { objective: "bun", search_queries: ["bun"], session_id: "session-1" });
});

test("Parallel searches the keywords alongside the goal", async () => {
	const { fetch, calls } = fakeFetch(() => parallelResponse());
	await parallelSearchProvider.search(request("Find Bun's release notes", ["bun release notes", "bun changelog"]), context(fetch));

	assert.deepEqual(calls[0]!.body.params.arguments, {
		objective: "Find Bun's release notes",
		search_queries: ["bun release notes", "bun changelog"],
		session_id: "session-1",
	});
});

test("the router sends one random session ID per session", async () => {
	const { fetch, calls } = fakeFetch(() => parallelResponse());
	const ids = ["first", "second"];
	const router = new WebSearchRouter([parallelSearchProvider], () => 0, () => ids.shift() ?? "spent");

	await router.search({ query: "q", keywords: [] }, context(fetch));
	await router.search({ query: "q", keywords: [] }, context(fetch));
	router.startSession();
	await router.search({ query: "q", keywords: [] }, context(fetch));

	assert.deepEqual(
		calls.map((call) => call.body.params.arguments.session_id),
		["first", "first", "second"],
	);
});

test("websearch tool trims keywords, drops blanks, and keeps at most three", async () => {
	const { fetch, calls } = fakeFetch(() => parallelResponse());
	const tool = createWebSearchTool({ router: new WebSearchRouter([parallelSearchProvider], () => 0, () => "s"), fetch, env: {} });
	await tool.execute("id", { query: "goal", keywords: [" one ", "", "two", "three", "four"] });

	assert.deepEqual(calls[0]!.body.params.arguments.search_queries, ["one", "two", "three"]);
});

test("keyless requests send no credentials", async () => {
	const { fetch, calls } = fakeFetch(byHost({ "mcp.exa.ai": exaResponse, "search.parallel.ai": parallelResponse }));
	await exaSearchProvider.search(request("q"), context(fetch));
	await parallelSearchProvider.search(request("q"), context(fetch));

	assert.equal(new URL(calls[0]!.url).search, "");
	assert.equal(calls[1]!.headers.authorization, undefined);
});

test("MCP tool errors and JSON-RPC errors are failures, not empty results", async () => {
	const toolError = Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "bad query" }] } });
	const { fetch } = fakeFetch(() => toolError);
	assert.deepEqual(await exaSearchProvider.search(request("q"), context(fetch)), {
		_tag: "err",
		error: { _tag: "SearchToolFailed", message: "bad query" },
	});

	const quota = Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "Rate limit exceeded" }] } });
	assert.deepEqual(await exaSearchProvider.search(request("q"), context(fakeFetch(() => quota).fetch)), {
		_tag: "err",
		error: { _tag: "SearchRateLimited", retryAfterMs: 60_000 },
	});

	assert.deepEqual(parseMcpResponse(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "nope" } })), {
		_tag: "err",
		error: { _tag: "SearchToolFailed", message: "nope" },
	});
	assert.deepEqual(parseMcpResponse("data: not json\n"), { _tag: "err", error: { _tag: "SearchResponseInvalid" } });
});

test("MCP notifications before the response are skipped", () => {
	const body = [
		`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}`,
		`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })}`,
	].join("\n");
	assert.deepEqual(parseMcpResponse(body), { _tag: "ok", value: { content: [] } });
});

test("Retry-After is read as seconds or an HTTP date, defaulting to a minute", () => {
	assert.equal(restMillis("30", 0), 30_000);
	assert.equal(restMillis(new Date(90_000).toUTCString(), 0), 90_000);
	assert.equal(restMillis(null, 0), 60_000);
	assert.equal(restMillis("soon", 0), 60_000);
});

test("parseExaResults drops records without a URL", () => {
	assert.deepEqual(parseExaResults("Title: x\nHighlights:\ny"), []);
});

test("the router keeps one provider for the session and picks again on a new session", async () => {
	const { fetch, calls } = fakeFetch(byHost({ "mcp.exa.ai": exaResponse, "search.parallel.ai": parallelResponse }));
	const picks = [0.9, 0.1];
	const router = new WebSearchRouter(SEARCH_PROVIDERS, () => picks.shift() ?? 0);

	for (let index = 0; index < 3; index += 1) await router.search({ query: "q", keywords: [] }, context(fetch));
	router.startSession();
	await router.search({ query: "q", keywords: [] }, context(fetch));

	assert.deepEqual(
		calls.map((call) => new URL(call.url).hostname),
		["search.parallel.ai", "search.parallel.ai", "search.parallel.ai", "mcp.exa.ai"],
	);
});

test("a rate-limited provider rests for Retry-After while the search moves to the other", async () => {
	let now = 0;
	let exaLimited = true;
	const { fetch, calls } = fakeFetch(
		byHost({
			"mcp.exa.ai": () => (exaLimited ? new Response("", { status: 429, headers: { "retry-after": "30" } }) : exaResponse()),
			"search.parallel.ai": parallelResponse,
		}),
	);
	const router = new WebSearchRouter(SEARCH_PROVIDERS, () => 0);
	const ctx = () => context(fetch, { now: () => now });

	const first = await router.search({ query: "q", keywords: [] }, ctx());
	assert.equal(first._tag === "ok" && first.value.provider.id, "parallel");

	exaLimited = false;
	router.startSession();
	now = 10_000;
	await router.search({ query: "q", keywords: [] }, ctx()); // Exa still resting: Parallel again.
	router.startSession();
	now = 31_000;
	const rested = await router.search({ query: "q", keywords: [] }, ctx());
	assert.equal(rested._tag === "ok" && rested.value.provider.id, "exa");

	assert.deepEqual(
		calls.map((call) => new URL(call.url).hostname),
		["mcp.exa.ai", "search.parallel.ai", "search.parallel.ai", "mcp.exa.ai"],
	);
});

test("a bad key or request is reported without switching", async () => {
	for (const status of [400, 401, 404]) {
		const { fetch, calls } = fakeFetch(() => new Response("", { status }));
		const result = await new WebSearchRouter(SEARCH_PROVIDERS, () => 0).search({ query: "q", keywords: [] }, context(fetch));

		assert.equal(calls.length, 1, `HTTP ${status}`);
		assert.equal(result._tag === "err" && result.error._tag, "SearchProviderFailed");
	}
});

test("refusals and server errors rest the provider for a minute and move the search", async () => {
	for (const status of [402, 403, 500, 503]) {
		let now = 0;
		const { fetch, calls } = fakeFetch(
			byHost({ "mcp.exa.ai": () => new Response("", { status }), "search.parallel.ai": parallelResponse }),
		);
		const router = new WebSearchRouter(SEARCH_PROVIDERS, () => 0);
		const ctx = () => context(fetch, { now: () => now });

		const first = await router.search({ query: "q", keywords: [] }, ctx());
		assert.equal(first._tag === "ok" && first.value.provider.id, "parallel", `HTTP ${status}`);
		router.startSession();
		now = 59_000;
		await router.search({ query: "q", keywords: [] }, ctx());
		router.startSession();
		now = 61_000;
		await router.search({ query: "q", keywords: [] }, ctx());

		assert.deepEqual(
			calls.map((call) => new URL(call.url).hostname),
			["mcp.exa.ai", "search.parallel.ai", "search.parallel.ai", "mcp.exa.ai", "search.parallel.ai"],
			`HTTP ${status}`,
		);
	}
});

test("websearch tool formats results and reports the provider", async () => {
	const { fetch } = fakeFetch(() => exaResponse());
	const tool = createWebSearchTool({ router: new WebSearchRouter(SEARCH_PROVIDERS, () => 0), fetch, env: {} });
	const result = await tool.execute("id", { query: "  pi agent  " });

	assert.deepEqual(result.details, { query: "pi agent", provider: "exa", providerName: "Exa", resultCount: 2 });
	assert.equal(
		result.content[0]!.text,
		"## [Pi Coding Agent](https://pi.dev/)\nPublished: 2026-11-01T00:00:00.000Z\n\nPi is a minimal agent harness.\n\n" +
			"## [https://example.com/untitled](https://example.com/untitled)\n\nSecond result.",
	);
	assert.equal(formatSearchResults([]), NO_SEARCH_RESULTS);
});

test("excerpts are cut at a word boundary near the limit and marked", () => {
	assert.equal(truncateExcerpt("  short  ", 10), "short");
	assert.equal(truncateExcerpt("the quick brown fox jumps", 22), "the quick brown fox…");
	assert.equal(truncateExcerpt("x".repeat(30), 10), `${"x".repeat(10)}…`);

	const long = `${"word ".repeat(400)}end`;
	const [, excerpt = ""] = formatSearchResults([{ url: "https://example.com/", content: long }]).split("\n\n");
	assert.ok(excerpt.endsWith("…"));
	assert.ok(excerpt.length <= SEARCH_MAX_EXCERPT_CHARACTERS + 1);
	assert.ok(excerpt.length > SEARCH_MAX_EXCERPT_CHARACTERS * 0.8);
});

test("websearch tool errors name the cause", async () => {
	const limited = fakeFetch(() => new Response("", { status: 429, headers: { "retry-after": "12" } }));
	const tool = createWebSearchTool({ router: new WebSearchRouter(SEARCH_PROVIDERS, () => 0), fetch: limited.fetch, env: {} });
	await assert.rejects(
		tool.execute("id", { query: "q" }),
		/^Error: Every web search provider failed; try again in 12s\. Exa: Web search rate limited \(HTTP 429\)\. Parallel: Web search rate limited \(HTTP 429\)$/,
	);
	assert.equal(limited.calls.length, 2);
	await assert.rejects(tool.execute("id", { query: "q" }), /^Error: Every web search provider is resting after recent failures; try again in 12s$/);
	assert.equal(limited.calls.length, 2);

	const mixed = fakeFetch(
		byHost({ "mcp.exa.ai": () => new Response("", { status: 403 }), "search.parallel.ai": () => new Response("", { status: 402 }) }),
	);
	const mixedTool = createWebSearchTool({ router: new WebSearchRouter(SEARCH_PROVIDERS, () => 0), fetch: mixed.fetch, env: {} });
	await assert.rejects(
		mixedTool.execute("id", { query: "q" }),
		/Exa: Web search request refused \(HTTP 403\)\. Parallel: Web search quota or balance exhausted \(HTTP 402\)$/,
	);

	const unauthorized = fakeFetch(() => new Response("", { status: 401 }));
	const authTool = createWebSearchTool({ router: new WebSearchRouter(SEARCH_PROVIDERS, () => 0), fetch: unauthorized.fetch, env: {} });
	await assert.rejects(authTool.execute("id", { query: "q" }), /^Error: Web search authentication failed \(HTTP 401\) \(Exa\)$/);

	await assert.rejects(authTool.execute("id", { query: "   " }), /query cannot be empty/);
});
