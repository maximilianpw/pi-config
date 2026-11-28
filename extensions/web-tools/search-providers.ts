import { readBodyWithLimit } from "./network.ts";
import { err, ok, type Result } from "./result.ts";

export const SEARCH_MAX_RESPONSE_BYTES = 256 * 1024;
export const SEARCH_DEFAULT_REST_MS = 60_000;
const SEARCH_USER_AGENT = "pi-web-tools-extension";

export type SearchProviderId = "exa" | "parallel";

export interface SearchResult {
	readonly url: string;
	readonly title?: string;
	readonly content?: string;
	/** Epoch milliseconds. */
	readonly published?: number;
}

export type SearchProviderError =
	| { readonly _tag: "SearchRateLimited"; readonly retryAfterMs: number }
	| { readonly _tag: "SearchHttpFailed"; readonly status: number }
	| { readonly _tag: "SearchToolFailed"; readonly message: string }
	| { readonly _tag: "SearchResponseInvalid" }
	| { readonly _tag: "SearchResponseTooLarge" }
	| { readonly _tag: "SearchRequestFailed"; readonly cause: unknown };

export interface SearchRequest {
	/** What to find, in words; providers without separate keywords search for it directly. */
	readonly query: string;
	/** Short keyword queries for providers that take them; empty means use `query`. */
	readonly keywords: readonly string[];
	/** A random identifier, stable for one Pi session, that keyless quotas are counted against. */
	readonly sessionId: string;
}

export interface SearchRequestContext {
	readonly fetch: typeof fetch;
	readonly signal: AbortSignal;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly now: () => number;
}

export interface SearchProvider {
	readonly id: SearchProviderId;
	readonly name: string;
	search(request: SearchRequest, context: SearchRequestContext): Promise<Result<readonly SearchResult[], SearchProviderError>>;
}

/**
 * Exa's hosted MCP endpoint works without a key; `EXA_API_KEY` raises its limits.
 * Its tool answers with one text block of `Title:`/`URL:`/`Highlights:` records.
 */
export const exaSearchProvider: SearchProvider = {
	id: "exa",
	name: "Exa",
	async search({ query }, context) {
		const url = new URL("https://mcp.exa.ai/mcp");
		const key = context.env.EXA_API_KEY?.trim();
		if (key) url.searchParams.set("exaApiKey", key);
		const result = await callMcpTool(context, url.toString(), "web_search_exa", { query, numResults: 8 });
		if (result._tag === "err") return result;
		const text = textBlocks(result.value)[0];
		return text === undefined ? err({ _tag: "SearchResponseInvalid" }) : ok(parseExaResults(text));
	},
};

/**
 * Parallel's hosted MCP endpoint works without a key; `PARALLEL_API_KEY` raises its limits.
 * It takes a goal (`objective`) plus keyword queries, and counts keyless limits per `session_id`.
 */
export const parallelSearchProvider: SearchProvider = {
	id: "parallel",
	name: "Parallel",
	async search({ query, keywords, sessionId }, context) {
		const key = context.env.PARALLEL_API_KEY?.trim();
		const result = await callMcpTool(
			context,
			"https://search.parallel.ai/mcp",
			"web_search",
			{ objective: query, search_queries: keywords.length ? keywords : [query], session_id: sessionId },
			key ? { authorization: `Bearer ${key}` } : {},
		);
		if (result._tag === "err") return result;
		const results = parseParallelResults(result.value);
		return results ? ok(results) : err({ _tag: "SearchResponseInvalid" });
	},
};

export const SEARCH_PROVIDERS: readonly SearchProvider[] = [exaSearchProvider, parallelSearchProvider];

/**
 * Calls one tool on a stateless hosted MCP server with a single JSON-RPC request, as OpenCode does;
 * these servers answer `tools/call` without an `initialize` handshake.
 */
export async function callMcpTool(
	context: SearchRequestContext,
	url: string,
	tool: string,
	args: Record<string, unknown>,
	headers: Record<string, string> = {},
): Promise<Result<Record<string, unknown>, SearchProviderError>> {
	const body = await postSearchRequest(
		context,
		url,
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
		{ accept: "application/json, text/event-stream", ...headers },
	);
	if (body._tag === "err") return body;

	const message = parseMcpResponse(body.value);
	if (message._tag === "err") return message;
	if (message.value.isError === true) {
		const text = textBlocks(message.value).join("\n").trim() || `${tool} returned an error`;
		// Keyless quotas can be reported as a tool error rather than HTTP 429.
		return /rate.?limit|too many requests/i.test(text)
			? err({ _tag: "SearchRateLimited", retryAfterMs: SEARCH_DEFAULT_REST_MS })
			: err({ _tag: "SearchToolFailed", message: text });
	}
	return message;
}

/** POSTs JSON and returns the bounded response body, mapping 429 to a rest period. */
async function postSearchRequest(
	context: SearchRequestContext,
	url: string,
	payload: Record<string, unknown>,
	headers: Record<string, string>,
): Promise<Result<string, SearchProviderError>> {
	let response: Response;
	try {
		response = await context.fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": SEARCH_USER_AGENT, ...headers },
			body: JSON.stringify(payload),
			signal: context.signal,
		});
	} catch (cause) {
		return err({ _tag: "SearchRequestFailed", cause });
	}

	if (response.status === 429) {
		await response.body?.cancel().catch(() => undefined);
		return err({ _tag: "SearchRateLimited", retryAfterMs: restMillis(response.headers.get("retry-after"), context.now()) });
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return err({ _tag: "SearchHttpFailed", status: response.status });
	}

	try {
		return ok((await readBodyWithLimit(response, SEARCH_MAX_RESPONSE_BYTES, context.signal)).buffer.toString("utf8"));
	} catch (cause) {
		return cause instanceof Error && cause.message.startsWith("Response too large")
			? err({ _tag: "SearchResponseTooLarge" })
			: err({ _tag: "SearchRequestFailed", cause });
	}
}

/** Finds the JSON-RPC response in a plain JSON or server-sent-events body, skipping notifications. */
export function parseMcpResponse(body: string): Result<Record<string, unknown>, SearchProviderError> {
	const payloads = [body, ...body.split("\n").flatMap((line) => (line.startsWith("data: ") ? [line.slice(6)] : []))];
	for (const payload of payloads) {
		const message = parseJsonObject(payload);
		if (!message || !("id" in message) || "method" in message) continue;
		if (isRecord(message.error)) {
			const text = typeof message.error.message === "string" ? message.error.message : "MCP request failed";
			return err({ _tag: "SearchToolFailed", message: text });
		}
		if (isRecord(message.result)) return ok(message.result);
	}
	return err({ _tag: "SearchResponseInvalid" });
}

export function parseExaResults(text: string): SearchResult[] {
	return text.split(/\n\n---\n\n/).flatMap((block) => {
		const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
		if (!url) return [];
		const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
		const content = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim();
		return [
			searchResult(url, {
				title: title === "N/A" ? undefined : title,
				content,
				published: block.match(/^Published:\s*(.+)$/m)?.[1]?.trim(),
			}),
		];
	});
}

export function parseParallelResults(result: Record<string, unknown>): SearchResult[] | undefined {
	const structured = result.structuredContent;
	if (!isRecord(structured) || !Array.isArray(structured.results)) return undefined;
	return structured.results.flatMap((item) => {
		if (!isRecord(item) || typeof item.url !== "string") return [];
		const excerpts = Array.isArray(item.excerpts) ? item.excerpts.filter((value) => typeof value === "string") : [];
		return [
			searchResult(item.url, {
				title: typeof item.title === "string" ? item.title : undefined,
				content: excerpts.join("\n\n"),
				published: typeof item.publish_date === "string" ? item.publish_date : undefined,
			}),
		];
	});
}

/** Reads `Retry-After` as seconds or an HTTP date, defaulting to one minute. */
export function restMillis(value: string | null, now: number): number {
	if (!value?.trim()) return SEARCH_DEFAULT_REST_MS;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : SEARCH_DEFAULT_REST_MS;
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, date - now) : SEARCH_DEFAULT_REST_MS;
}

function searchResult(
	url: string,
	fields: { readonly title?: string; readonly content?: string; readonly published?: string },
): SearchResult {
	const published = fields.published && fields.published !== "N/A" ? Date.parse(fields.published) : Number.NaN;
	return {
		url,
		...(fields.title ? { title: fields.title } : {}),
		...(fields.content ? { content: fields.content } : {}),
		...(Number.isFinite(published) ? { published } : {}),
	};
}

function textBlocks(result: Record<string, unknown>): string[] {
	if (!Array.isArray(result.content)) return [];
	return result.content.flatMap((item) => (isRecord(item) && typeof item.text === "string" && item.text ? [item.text] : []));
}

function parseJsonObject(payload: string): Record<string, unknown> | undefined {
	const trimmed = payload.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(trimmed);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
