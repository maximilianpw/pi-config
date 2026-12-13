import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CLIPROXYAPI_PROVIDER_ID,
	createConfiguredCLIProxyAPIQuotaClient,
	quotaProviderForModel,
	type CLIProxyAPIClient,
	type CLIProxyAPIModelQuota,
} from "./cliproxyapi/client.ts";

const STATUS_KEY = "cliproxyapi-usage";

function formatUsedPercent(usedPercent: number): string {
	return Number.isInteger(usedPercent)
		? String(usedPercent)
		: usedPercent.toFixed(1);
}

function highestQuotaUsage(quota: CLIProxyAPIModelQuota): number {
	return Math.max(...quota.windows.map((window) => window.usedPercent));
}

const STALE_AFTER_MINUTES = 5;

function sampleAge(quota: CLIProxyAPIModelQuota, now: number): number {
	return Math.max(0, Math.floor((now - quota.fetchedAtMs) / 60_000));
}

export function formatCLIProxyAPIQuotaText(quota: CLIProxyAPIModelQuota, now = Date.now()): string {
	const usedPercent = formatUsedPercent(highestQuotaUsage(quota));
	const accountStatus =
		quota.totalAccounts > 1 || quota.readyAccounts === 0
			? ` · ${quota.readyAccounts}/${quota.totalAccounts} ready`
			: "";
	const minutes = sampleAge(quota, now);
	const age = minutes >= STALE_AFTER_MINUTES ? ` · oldest sample ${minutes}m ago` : "";
	return `account ${usedPercent}% used${accountStatus}${age}`;
}

function quotaColor(quota: CLIProxyAPIModelQuota): "error" | "warning" | "success" {
	const highestUsage = highestQuotaUsage(quota);
	if (quota.readyAccounts === 0 || highestUsage >= 100) return "error";
	if (highestUsage >= 80 || sampleAge(quota, Date.now()) >= STALE_AFTER_MINUTES) return "warning";
	return "success";
}

function clearStatus(ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
}

// Models with the same provider share the service's selected account reading.
export function quotaReader(client: CLIProxyAPIClient, now = Date.now) {
	let pending: { provider: string; abort: AbortController; result: Promise<CLIProxyAPIModelQuota | null> } | undefined;
	const cache = new Map<string, { expires: number; value: CLIProxyAPIModelQuota | null }>();
	function cancel() {
		pending?.abort.abort();
		pending = undefined;
	}
	function read(modelId: string): Promise<CLIProxyAPIModelQuota | null> {
		const provider = quotaProviderForModel(modelId);
		if (pending?.provider === provider) return pending.result;
		cancel();
		if (!provider) return Promise.resolve(null);
		const hit = cache.get(provider);
		if (hit && hit.expires > now()) return Promise.resolve(hit.value);
		const abort = new AbortController();
		const result = client.getModelQuota(modelId, { signal: abort.signal }).then((value) => {
			if (!abort.signal.aborted) cache.set(provider, { value, expires: now() + 15_000 });
			return value;
		}).finally(() => {
			if (pending?.abort === abort) pending = undefined;
		});
		pending = { provider, abort, result };
		return result;
	}
	return { read, cancel };
}

export default function cliProxyAPIUsage(pi: ExtensionAPI): void {
	const reader = quotaReader(createConfiguredCLIProxyAPIQuotaClient());
	let refreshGeneration = 0;

	function refresh(
		ctx: ExtensionContext,
		provider: string | undefined,
		modelId: string | undefined,
	): void {
		const generation = ++refreshGeneration;
		if (!ctx.hasUI || provider !== CLIPROXYAPI_PROVIDER_ID || modelId === undefined) {
			reader.cancel();
			clearStatus(ctx);
			return;
		}

		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "quota …"));
		void reader.read(modelId)
			.then((quota) => {
				if (generation !== refreshGeneration) return;
				if (quota === null) {
					clearStatus(ctx);
					return;
				}
				ctx.ui.setStatus(
					STATUS_KEY,
					ctx.ui.theme.fg(quotaColor(quota), formatCLIProxyAPIQuotaText(quota)),
				);
			})
			.catch(() => {
				if (generation !== refreshGeneration) return;
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "quota unavailable"));
			});
	}

	pi.on("session_start", (_event, ctx) => {
		refresh(ctx, ctx.model?.provider, ctx.model?.id);
	});

	pi.on("model_select", (event, ctx) => {
		refresh(ctx, event.model.provider, event.model.id);
	});

	pi.on("agent_settled", (_event, ctx) => {
		refresh(ctx, ctx.model?.provider, ctx.model?.id);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		refreshGeneration += 1;
		reader.cancel();
		clearStatus(ctx);
	});
}
