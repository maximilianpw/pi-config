import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, discoverAndLoadExtensions, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { measureContext } from "../extensions/context.ts";
import { buildUsageMap, calculateFitMapScale } from "../extensions/context-view/vendor/usage-map.ts";
import { missingFallbacks } from "../extensions/doctor.ts";
import review, { allowedReviewTool, reviewTarget } from "../extensions/review.ts";
import { GIT_ENV_PREFIX } from "../extensions/shared/vcs.ts";
import { withHerdrDialog } from "../extensions/shared/herdr-dialog.ts";

test("Pi SDK discovers the local extensions and commands offline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-load-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network access at startup"); });
  // Registration only: never start a session, resolve credentials, or connect to a terminal.
  const { extensions, errors } = await discoverAndLoadExtensions([], dir, process.cwd());
  assert.deepEqual(errors, []);
  const commands = extensions.flatMap(ext => [...ext.commands.keys()]);
  assert.equal(commands.length, new Set(commands).size);
  for (const command of ["commands", "doctor", "review", "end-review", "skills-profile", "context", "sessions", "checkpoint", "handoff"]) {
    assert.ok(commands.includes(command), command);
  }
  assert.ok(extensions.some(ext => ext.path.endsWith("herdr-agent-state.ts")));
});

test("offline model check distinguishes explicit models from scopes", () => {
  assert.deepEqual(missingFallbacks({ defaultProvider: "cliproxyapi", defaultModel: "gpt-6.3-astra",
    enabledModels: ["cliproxyapi/*", "other/model", "cliproxyapi/new-model"] }), ["cliproxyapi/new-model"]);
});

test("context estimates exclude hidden commands, do not retain text and separate skills", () => {
  const report = measureContext("<skills>\nsecret words\n</skills>", [], [
    { role: "user", content: "sample", timestamp: 0 },
    { role: "bashExecution", command: "ignored", output: "ignored", exitCode: 0, cancelled: false, truncated: false, timestamp: 0, excludeFromContext: true },
    { role: "toolResult", toolName: "bash", toolCallId: "one", content: [{ type: "text", text: "result" }], isError: false, timestamp: 1 },
  ]);
  assert.deepEqual(report.sections.map(s => s.name), ["skills"]);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0][0], "bash");
  assert.doesNotMatch(JSON.stringify(report), /sample|ignored|secret words/);
  const usage = { ...report, reported: { contextWindow: 100_000 } };
  assert.equal(calculateFitMapScale(usage), 10_000);
  assert.equal(buildUsageMap(usage, 32, 2)?.cells.length, 64);
});

test("review permits only the selected diff and file inspection", () => {
  const working = reviewTarget("working") ?? [];
  assert.ok(allowedReviewTool(working, "bash", GIT_ENV_PREFIX + "git --no-optional-locks status --short"));
  assert.ok(!allowedReviewTool(working, "bash", GIT_ENV_PREFIX + "git checkout main"));
  const commands = reviewTarget("pr 123");
  assert.deepEqual(commands, ["gh pr view 123", "gh pr diff 123"]);
  assert.equal(allowedReviewTool(commands, "bash", "gh pr diff 123"), true);
  assert.equal(allowedReviewTool(commands, "bash", "gh pr checkout 123"), false);
  assert.equal(allowedReviewTool(commands, "write", undefined), false);
  assert.equal(allowedReviewTool(commands, "read", undefined), true);
  assert.equal(reviewTarget("base -p"), undefined);
  assert.equal(reviewTarget("commit a b"), undefined);
  assert.deepEqual(reviewTarget("jj"), ["jj status", "jj diff -r @"]);
});

test("leaving a review persists the original branch for resume without another turn", async () => {
  const session = SessionManager.inMemory("/fixture");
  session.appendCustomEntry("root");
  const user = (content: string) => session.appendMessage({ role: "user", content, timestamp: 0 });
  const original = user("initial task");
  const commands = new Map<string, (args: string, context: unknown) => Promise<void>>();
  // SAFETY: this test supplies only review's registration, persistence and message methods.
  review({
    on() {},
    registerCommand(name: string, command: { handler: (args: string, context: unknown) => Promise<void> }) {
      commands.set(name, command.handler);
    },
    appendEntry: session.appendCustomEntry.bind(session),
    sendUserMessage: user,
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui", sessionManager: session, isIdle: () => true, hasPendingMessages: () => false,
    ui: { setStatus() {}, setEditorText() {} },
    async navigateTree(id: string) {
      const entry = session.getEntry(id);
      assert.ok(entry);
      const target = entry.type === "message" ? entry.parentId : id;
      assert.ok(target);
      session.branch(target);
      return { cancelled: false };
    },
  };
  await commands.get("review")?.("files README.md", ctx);
  assert.ok(!session.getBranch().some(e => e.id === original));
  await commands.get("end-review")?.("", ctx);
  assert.equal(session.getLeafId(), session.getEntries().at(-1)?.id);
  assert.ok(session.getBranch().some(e => e.id === original));
  assert.equal(session.buildSessionProjection().messages.length, 1);
});

test("Herdr unblocks even when a dialog throws", async () => {
  const events = createEventBus();
  const states: unknown[] = [];
  events.on("herdr:blocked", value => { states.push(value); });
  await assert.rejects(withHerdrDialog({ events }, "Approval", async () => { throw new Error("cancel"); }));
  assert.deepEqual(states, [{ active: true, label: "Approval" }, { active: false }]);
});
