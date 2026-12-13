import type {
	AnyModel,
	Api,
	AssistantMessageEventStream,
	Context,
	Model,
	ModelsStoreEntry,
	ModelThinkingLevel,
	SimpleStreamOptions,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { streamSimple as streamSimpleByApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import {
	CLIPROXYAPI_PROVIDER_ID as PROVIDER_ID,
	resolveCLIProxyAPIConnection,
	type CLIProxyAPIConnection,
	type CLIProxyAPIEnvironment,
	type ResolveCLIProxyAPIConnectionOptions,
} from "./cliproxyapi/client.ts";

// Pi v1 providers can also register image and classifier models; this catalog is chat-only.
type ProviderChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

const API = "openai-responses";
// Only this model has a verified CLIProxyAPI priority-tier alias. Do not infer
// Fast support from newer Sol model names.
const SOL_MODEL_ID = "gpt-5.6-sol";
const SOL_FAST_MODEL_ID = `${SOL_MODEL_ID}-fast`;
const PRIORITY_SERVICE_TIER = "priority";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const THINKING_LEVELS: readonly Exclude<ModelThinkingLevel, "off">[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

interface CLIProxyAPICatalogModel {
	id: string;
	name: string;
	reasoningLevels: Exclude<ModelThinkingLevel, "off">[];
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function isThinkingLevel(value: string): value is Exclude<ModelThinkingLevel, "off"> {
	return (
		value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	);
}

function parseReasoningLevels(value: unknown): Exclude<ModelThinkingLevel, "off">[] {
	if (!Array.isArray(value)) return [];

	const levels = new Set<Exclude<ModelThinkingLevel, "off">>();
	for (const entry of value) {
		if (!isRecord(entry) || typeof entry.effort !== "string" || !isThinkingLevel(entry.effort)) continue;
		levels.add(entry.effort);
	}
	return THINKING_LEVELS.filter((level) => levels.has(level));
}

function parseInputModalities(value: unknown): ("text" | "image")[] {
	if (!Array.isArray(value)) return ["text"];
	const input: ("text" | "image")[] = [];
	if (value.includes("text")) input.push("text");
	if (value.includes("image")) input.push("image");
	return input.length > 0 ? input : ["text"];
}

export function parseCLIProxyAPIReasoningCatalog(
	payload: unknown,
): ReadonlyMap<string, Exclude<ModelThinkingLevel, "off">[]> {
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("CLIProxyAPI reasoning catalog response must contain a data array");
	}

	const models = new Map<string, Exclude<ModelThinkingLevel, "off">[]>();
	for (const entry of payload.data) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
			throw new Error("CLIProxyAPI returned a reasoning model without a valid id");
		}
		if (!Array.isArray(entry.reasoning_efforts)) {
			models.set(entry.id, []);
			continue;
		}

		const levels = entry.reasoning_efforts.map((effort) =>
			isRecord(effort) && typeof effort.value === "string" ? { effort: effort.value } : effort,
		);
		models.set(entry.id, parseReasoningLevels(levels));
	}
	return models;
}

export function parseCLIProxyAPICatalog(
	payload: unknown,
	reasoningCatalog: ReadonlyMap<string, Exclude<ModelThinkingLevel, "off">[]> = new Map(),
): CLIProxyAPICatalogModel[] {
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error("CLIProxyAPI catalog response must contain a models array");
	}

	const models = new Map<string, CLIProxyAPICatalogModel>();
	for (const entry of payload.models) {
		if (!isRecord(entry) || typeof entry.slug !== "string" || entry.slug.length === 0) {
			throw new Error("CLIProxyAPI returned a catalog model without a valid slug");
		}
		if (entry.visibility === "hide" || entry.supported_in_api === false) continue;

		const contextWindow = positiveInteger(entry.context_window, 128_000);
		const maxTokens = positiveInteger(entry.max_tokens, Math.min(contextWindow, 65_536));
		models.set(entry.slug, {
			id: entry.slug,
			name:
				typeof entry.display_name === "string" && entry.display_name.length > 0
					? entry.display_name
					: entry.slug,
			reasoningLevels: reasoningCatalog.get(entry.slug) ?? [],
			input: parseInputModalities(entry.input_modalities),
			contextWindow,
			maxTokens: Math.min(maxTokens, contextWindow),
		});
	}

	if (models.size === 0) {
		throw new Error("CLIProxyAPI returned no visible inference models");
	}
	return [...models.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function thinkingLevelMap(levels: readonly Exclude<ModelThinkingLevel, "off">[]): ThinkingLevelMap {
	const supported = new Set(levels);
	const result: ThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		result[level] = supported.has(level) ? level : null;
	}
	return result;
}

export function toProviderModel(model: CLIProxyAPICatalogModel): ProviderChatModelConfig {
	const reasoning = model.reasoningLevels.length > 0;
	return {
		id: model.id,
		name: `${model.name} via CLIProxyAPI`,
		reasoning,
		...(reasoning ? { thinkingLevelMap: thinkingLevelMap(model.reasoningLevels) } : {}),
		input: model.input,
		cost: ZERO_COST,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

export function addSolFastVariant(
	models: readonly ProviderChatModelConfig[],
): ProviderChatModelConfig[] {
	const modelIds = new Set(models.map((model) => model.id));
	return models.flatMap((model) => {
		if (model.id !== SOL_MODEL_ID || modelIds.has(SOL_FAST_MODEL_ID)) return [model];
		return [model, { ...model, id: SOL_FAST_MODEL_ID, name: `${model.name} (Fast)` }];
	});
}

export function rewriteCLIProxyAPIFastRequest(payload: unknown, modelId: string): unknown {
	if (modelId !== SOL_FAST_MODEL_ID) return payload;
	if (!isRecord(payload)) {
		throw new Error("CLIProxyAPI Fast Mode request payload must be an object");
	}
	return {
		...payload,
		model: SOL_MODEL_ID,
		service_tier: PRIORITY_SERVICE_TIER,
	};
}

/** Apply the Fast Mode alias rewrite to normal turns, compaction, and branch summaries. */
export function createCLIProxyAPIFastStream(): (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream {
	return (model, context, options = {}) => {
		const callerOnPayload = options.onPayload;
		return streamSimpleByApi(model, context, {
			...options,
			onPayload: async (payload, requestModel) => {
				const transformed = await callerOnPayload?.(payload, requestModel);
				return rewriteCLIProxyAPIFastRequest(
					transformed === undefined ? payload : transformed,
					model.id,
				);
			},
		});
	};
}

function fallbackModel(
	id: string,
	name: string,
	contextWindow: number,
	maxTokens: number,
	reasoningLevels: Exclude<ModelThinkingLevel, "off">[],
): ProviderChatModelConfig {
	return toProviderModel({
		id,
		name,
		reasoningLevels,
		input: ["text", "image"],
		contextWindow,
		maxTokens,
	});
}

export const FALLBACK_MODELS = addSolFastVariant([
	fallbackModel(SOL_MODEL_ID, "GPT 5.6 Sol", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-5.6-luna", "GPT 5.6 Luna", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-5.6-terra", "GPT 5.6 Terra", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6-astra", "GPT 6.0 Astra", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6-luna", "GPT 6.0 Luna", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6-sol", "GPT 6.0 Sol", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6.1-sol", "GPT 6.1 Sol", 500_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	// GPT-6.2 rejects reasoning effort none and minimal, so it has no `off` or `minimal` level.
	fallbackModel("gpt-6.2-astra", "GPT 6.2 Astra", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6.2-sol", "GPT 6.2 Sol", 500_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("gpt-6.3-astra", "GPT 6.3 Astra", 272_000, 128_000, ["low", "medium", "high", "xhigh", "max"]),
	fallbackModel("grok-4.6", "Grok 4.6", 500_000, 65_536, ["low", "medium", "high", "xhigh"]),
	fallbackModel("grok-4.7", "Grok 4.7", 500_000, 65_536, ["low", "medium", "high", "xhigh"]),
]);

async function fetchCatalog(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
	const response = await fetch(url, { headers, signal });
	if (!response.ok) {
		throw new Error(`CLIProxyAPI model request failed with HTTP ${response.status}`);
	}
	return response.json();
}

async function fetchModels(
	baseUrl: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<ProviderChatModelConfig[]> {
	const modelsUrl = `${baseUrl}/models`;
	const headers = {
		accept: "application/json",
		authorization: `Bearer ${apiKey}`,
	};
	const [catalogPayload, reasoningPayload] = await Promise.all([
		fetchCatalog(`${modelsUrl}?client_version=pi`, headers, signal),
		fetchCatalog(modelsUrl, { ...headers, "user-agent": "grok-shell/pi" }, signal),
	]);
	const reasoningCatalog = parseCLIProxyAPIReasoningCatalog(reasoningPayload);
	return addSolFastVariant(
		parseCLIProxyAPICatalog(catalogPayload, reasoningCatalog).map(toProviderModel),
	);
}

/**
 * The stored snapshot keeps the endpoint it was fetched from. Rebind it to the current connection,
 * because a model's own baseUrl overrides the provider's and would send today's key to an old host.
 */
function storedModels(
	stored: Readonly<ModelsStoreEntry> | undefined,
	baseUrl: string,
): ProviderChatModelConfig[] | undefined {
	const models = (stored?.models ?? [])
		.filter(
			(model: AnyModel): model is Model<Api> =>
				model.provider === PROVIDER_ID && (model.type === undefined || model.type === "chat"),
		)
		.map((model) => ({ ...model, api: API, baseUrl }));
	return models.length > 0 ? models : undefined;
}

function connectionOrProblem(
	environment: CLIProxyAPIEnvironment,
	options: ResolveCLIProxyAPIConnectionOptions,
): { readonly _tag: "ok"; readonly connection: CLIProxyAPIConnection } | { readonly _tag: "err"; readonly message: string } {
	try {
		return { _tag: "ok", connection: resolveCLIProxyAPIConnection(environment, options) };
	} catch (error) {
		return { _tag: "err", message: error instanceof Error ? error.message : String(error) };
	}
}

// Pi awaits the no-network refresh phases before the session starts, so startup only reads the
// stored snapshot; the live catalog is fetched in Pi's background refresh and persisted for next launch.
// A host without CLIProxyAPI configuration (for example after /transfer) gets no provider and one warning.
export default function cliProxyAPIModels(
	pi: ExtensionAPI,
	environment: CLIProxyAPIEnvironment = process.env,
	options: ResolveCLIProxyAPIConnectionOptions = {},
): void {
	const resolved = connectionOrProblem(environment, options);
	if (resolved._tag === "err") {
		let warned = false;
		pi.on("session_start", (_event, ctx) => {
			if (warned || !ctx.hasUI) return;
			warned = true;
			ctx.ui.notify(`CLIProxyAPI models are unavailable: ${resolved.message}`, "warning");
		});
		return;
	}
	const { connection } = resolved;

	pi.registerProvider(PROVIDER_ID, {
		name: "CLIProxyAPI",
		baseUrl: connection.baseUrl,
		apiKey: connection.apiKey,
		api: API,
		models: FALLBACK_MODELS,
		streamSimple: createCLIProxyAPIFastStream(),
		async refreshModels(context) {
			const cached = storedModels(context.stored, connection.baseUrl) ?? FALLBACK_MODELS;
			if (!context.allowNetwork) return cached;

			const models = await fetchModels(
				connection.baseUrl,
				connection.apiKey,
				AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]),
			);
			await context.publish({
				persist: {
					models: models.map((model) => ({
						...model,
						provider: PROVIDER_ID,
						api: API,
						baseUrl: connection.baseUrl,
					})),
					checkedAt: Date.now(),
				},
			});
			return models;
		},
	});
}
