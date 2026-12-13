import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

import { conversationSections } from "../extensions/copy-all.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fleetEvidence, handoffTranscript } from "../extensions/handoff.ts";
import { createVcsChanges, promptForVcs } from "../extensions/vcs-changes.ts";

let nextId = 0;
function entry(fields: Record<string, unknown>): SessionEntry {
  nextId += 1;
  // SAFETY: the helpers read only type, id, message, and compaction fields.
  return { id: `e${nextId}`, parentId: null, timestamp: "2026-11-27T00:00:00.000Z", ...fields } as unknown as SessionEntry;
}
const user = (text: string) => entry({ type: "message", message: { role: "user", content: text, timestamp: 0 } });
const assistant = (content: unknown[]) =>
  entry({ type: "message", message: { role: "assistant", content, timestamp: 0 } });

test("/copy-all keeps user and assistant text, marks images, and skips tool calls and thinking", () => {
  const branch = [
    user("Fix the bug"),
    assistant([{ type: "thinking", thinking: "hmm" }, { type: "toolCall", id: "t", name: "bash", arguments: {} }]),
    entry({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } }),
    assistant([{ type: "text", text: "Fixed." }, { type: "image", data: "", mimeType: "image/png" }]),
  ];
  assert.deepEqual(conversationSections(branch), ["USER:\nFix the bug", "ASSISTANT:\nFixed.\n[image]"]);
});

test("/handoff sends the compaction summary and kept entries, not what compaction dropped", () => {
  const session = SessionManager.inMemory("/test");
  const add = (content: string) => session.appendMessage({ role: "user", content, timestamp: 0 });
  add("old request");
  const kept = add("kept request");
  session.appendCompaction("Summary of earlier work", kept, 1000);
  session.appendContextEdit(add("removed"), null);
  session.appendContextEdit(add("superseded"), { content: "updated" });
  add("new request");
  const text = handoffTranscript(session);
  assert.match(text, /Summary of earlier work.*kept request.*updated.*new request/s);
  assert.doesNotMatch(text, /old request|removed|superseded/);
});

test("/changes asks for jj commands in jj repositories, without snapshotting the working copy", async () => {
  const probes: string[] = [];
  const sent: string[] = [];
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const pi = {
    registerCommand: (_name: string, command: { handler: typeof handler }) => (handler = command.handler),
    sendUserMessage: (text: string) => sent.push(text),
  };
  // SAFETY: /changes uses only registerCommand and sendUserMessage.
  createVcsChanges(async (command, args) => {
    probes.push(`${command} ${args.join(" ")}`);
    return "/repo";
  })(pi as unknown as ExtensionAPI);
  await handler?.("", { cwd: "/repo", isIdle: () => true, ui: { notify() {} } });
  assert.deepEqual(probes, ["jj root --ignore-working-copy"]);
  assert.deepEqual(sent, [promptForVcs("jj")]);
  assert.match(promptForVcs("git"), /git status --short/);
});

test("/handoff adds only bounded local Fleet results and works without Fleet", async () => {
  const evidence = await fleetEvidence({
    exec: async (name, args, options) => {
      assert.equal(name, "fleet");
      assert.deepEqual(args, ["handoff", "--json"]);
      assert.equal(options?.cwd, "/repo");
      const jobs = ["check · stale after edits\nline", 42, "a", "b", "c", "d", "excluded"];
      return { stdout: JSON.stringify({ jobs, logs: "private" }), stderr: "", code: 0, killed: false, truncated: false };
    },
  }, "/repo");
  assert.match(evidence, /check · stale after edits line/);
  assert.doesNotMatch(evidence, /private|excluded|42/);
  assert.equal(await fleetEvidence({ exec: async () => { throw new Error("missing"); } }, "/repo"), "");
});
