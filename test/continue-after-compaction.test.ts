import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import checkpoints from "../extensions/continue-after-compaction.ts";

test("only an explicitly approved checkpoint requests compaction; no synthetic user turn", async () => {
  let handle: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  // SAFETY: the extension registers only a command. Any attempt to hook or prompt fails the test.
  checkpoints({ registerCommand(name: string, command: { handler: typeof handle }) {
    assert.equal(name, "checkpoint"); handle = command.handler;
  } } as unknown as ExtensionAPI);
  assert.ok(handle);
  const calls: string[] = [];
  const ctx = { mode: "tui", isIdle: () => true, hasPendingMessages: () => false,
    ui: { confirm: async () => false }, compact: (options: { customInstructions: string }) => calls.push(options.customInstructions) };
  await handle("", ctx);
  assert.equal(calls.length, 0);
  ctx.ui.confirm = async () => true;
  await handle("", ctx);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /next unfinished/);
});
