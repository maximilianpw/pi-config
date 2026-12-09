/**
 * Rex session context: Pi's counterpart of the SessionStart hook `rex skill setup`
 * installs for Claude Code and Codex. Pi has no hook config, so this extension
 * runs the same `rex __internal session-start` command and adds its output (the
 * pane's REX_BLOCK, how to use the rex CLI, and the session-naming request) to
 * the system prompt as a <rex> section.
 *
 * Outside Rex (no REX_BLOCK) it does nothing. If rex fails or is missing, the
 * prompt goes without the section, like the hook's `|| true`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { rexCliPath } from "./rex-transfer.ts";

export const REX_SECTION = "rex";
/** The hook Rex installs for Claude Code and Codex uses the same limit. */
const TIMEOUT_MS = 5000;

export default function rexSessionContext(pi: ExtensionAPI): void {
	if (!process.env.REX_BLOCK) {
		return;
	}

	// The output depends only on the pane and the installed rex, so one run per process will do.
	let context: Promise<string | undefined> | undefined;
	const loadContext = (): Promise<string | undefined> => {
		context ??= pi
			.exec(rexCliPath(), ["__internal", "session-start", "--agent", "pi"], { timeout: TIMEOUT_MS })
			.then((result) => (result.code === 0 ? result.stdout.trim() || undefined : undefined))
			.catch(() => undefined);
		return context;
	};

	// Start it early so the first prompt doesn't wait on rex.
	pi.on("session_start", () => {
		void loadContext();
	});

	pi.on("before_agent_start", async (event) => {
		const text = await loadContext();
		if (text) {
			event.systemPromptOptions.sections[REX_SECTION] = text;
		}
	});
}
