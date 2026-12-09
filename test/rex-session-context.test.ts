import assert from "node:assert/strict";
import test from "node:test";

import rexSessionContext, { REX_SECTION } from "../extensions/rex-session-context.ts";

const BLOCK = "block:01a21c84-0dda-774b-8e36-5b9471320ff9";

type Handler = (event?: unknown) => unknown;
type ExecResult = { code: number; stdout: string; stderr: string };

function load(rexBlock: string | undefined, exec: () => Promise<ExecResult>) {
	const handlers = new Map<string, Handler>();
	const execs: Array<{ command: string; args: string[]; options: unknown }> = [];
	const saved = process.env.REX_BLOCK;
	if (rexBlock === undefined) delete process.env.REX_BLOCK;
	else process.env.REX_BLOCK = rexBlock;
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		exec: (command: string, args: string[], options: unknown) => {
			execs.push({ command, args, options });
			return exec();
		},
	};
	try {
		rexSessionContext(pi as never);
	} finally {
		if (saved === undefined) delete process.env.REX_BLOCK;
		else process.env.REX_BLOCK = saved;
	}
	return { handlers, execs };
}

async function startTurn(handlers: Map<string, Handler>): Promise<Record<string, string>> {
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	await handlers.get("before_agent_start")?.(event);
	return event.systemPromptOptions.sections;
}

test("outside Rex the extension registers nothing", () => {
	const { handlers } = load(undefined, async () => ({ code: 0, stdout: "", stderr: "" }));
	assert.equal(handlers.size, 0);
});

test("adds the rex session-start output as a prompt section, running rex once", async () => {
	const { handlers, execs } = load(BLOCK, async () => ({ code: 0, stdout: "You're running in a Rex terminal.\n", stderr: "" }));
	handlers.get("session_start")?.();
	assert.deepEqual(await startTurn(handlers), { [REX_SECTION]: "You're running in a Rex terminal." });
	assert.deepEqual(await startTurn(handlers), { [REX_SECTION]: "You're running in a Rex terminal." });
	assert.equal(execs.length, 1);
	assert.deepEqual(execs[0]?.args, ["__internal", "session-start", "--agent", "pi"]);
});

test("a failing or missing rex leaves the prompt alone", async () => {
	const failing = load(BLOCK, async () => ({ code: 1, stdout: "partial", stderr: "no server" }));
	assert.deepEqual(await startTurn(failing.handlers), {});
	const missing = load(BLOCK, async () => {
		throw new Error("ENOENT");
	});
	assert.deepEqual(await startTurn(missing.handlers), {});
});
