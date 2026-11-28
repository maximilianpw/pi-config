import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "./result.ts";
import {
	SEARCH_DEFAULT_REST_MS,
	type SearchProvider,
	type SearchProviderError,
	type SearchProviderId,
	type SearchRequest,
	type SearchRequestContext,
	type SearchResult,
} from "./search-providers.ts";

export interface RoutedSearch {
	readonly provider: SearchProvider;
	readonly results: readonly SearchResult[];
}

export interface SearchProviderFailure {
	readonly provider: SearchProvider;
	readonly error: SearchProviderError;
}

export type WebSearchError =
	| {
			readonly _tag: "AllSearchProvidersResting";
			readonly retryAfterMs: number;
			/** Failures in this search; empty when every provider was already resting. */
			readonly failures: readonly SearchProviderFailure[];
	  }
	| { readonly _tag: "SearchProviderFailed"; readonly provider: SearchProvider; readonly error: SearchProviderError };

/**
 * Picks one provider at random and keeps it for the session, so results stay consistent while
 * keyless quotas are spread across sessions. A provider that rate-limits rests for its
 * `Retry-After` time, and one that refuses (402, 403) or breaks (5xx) rests for a minute; either
 * way the search moves to another. Other failures, such as a bad key, are reported as they are.
 * Each session also gets a fresh random ID, so providers can count keyless limits per conversation
 * without learning Pi's own session ID.
 */
export class WebSearchRouter {
	#current: SearchProviderId | undefined;
	#sessionId: string;
	readonly #restingUntil = new Map<SearchProviderId, number>();

	constructor(
		private readonly providers: readonly SearchProvider[],
		private readonly random: () => number = Math.random,
		private readonly newSessionId: () => string = randomUUID,
	) {
		this.#sessionId = newSessionId();
	}

	/** Forget the session's provider and ID; rest periods are process-wide and survive. */
	startSession(): void {
		this.#current = undefined;
		this.#sessionId = this.newSessionId();
	}

	async search(
		search: Omit<SearchRequest, "sessionId">,
		context: SearchRequestContext,
	): Promise<Result<RoutedSearch, WebSearchError>> {
		const request: SearchRequest = { ...search, sessionId: this.#sessionId };
		const attempted = new Set<SearchProviderId>();
		const failures: SearchProviderFailure[] = [];
		for (let provider = this.#pick(context.now(), attempted); provider; provider = this.#pick(context.now(), attempted)) {
			attempted.add(provider.id);
			this.#current = provider.id;
			const result = await provider.search(request, context);
			if (result._tag === "ok") return ok({ provider, results: result.value });
			const restMs = restAfter(result.error);
			if (restMs === undefined) return err({ _tag: "SearchProviderFailed", provider, error: result.error });
			failures.push({ provider, error: result.error });
			this.#restingUntil.set(provider.id, context.now() + restMs);
		}
		const now = context.now();
		const soonest = Math.min(...[...this.#restingUntil.values()].map((until) => until - now));
		return err({
			_tag: "AllSearchProvidersResting",
			retryAfterMs: Number.isFinite(soonest) ? Math.max(0, soonest) : 0,
			failures,
		});
	}

	#pick(now: number, attempted: ReadonlySet<SearchProviderId>): SearchProvider | undefined {
		for (const [id, until] of this.#restingUntil) {
			if (until <= now) this.#restingUntil.delete(id);
		}
		const available = this.providers.filter((provider) => !this.#restingUntil.has(provider.id) && !attempted.has(provider.id));
		return available.find((provider) => provider.id === this.#current) ?? available[Math.floor(this.random() * available.length)];
	}
}

/** How long a provider rests after this failure, or undefined when the failure is not the provider's to fix. */
export function restAfter(error: SearchProviderError): number | undefined {
	if (error._tag === "SearchRateLimited") return error.retryAfterMs;
	if (error._tag !== "SearchHttpFailed") return undefined;
	const { status } = error;
	return status === 402 || status === 403 || status >= 500 ? SEARCH_DEFAULT_REST_MS : undefined;
}
