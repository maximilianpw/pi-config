import assert from "node:assert/strict";
import test from "node:test";
import { registerOnReload } from "../extensions/herdr-reload.ts";

const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/fixture.sock", HERDR_PANE_ID: "w7:p1" };
const reload = { type: "session_start", reason: "reload" } as const;
const ctx = {
  mode: "tui",
  sessionManager: { getSessionId: () => "test-id", getSessionFile: () => "/tmp/a session.jsonl" },
} as const;

function fixture(overrides = {}) {
  const calls: string[][] = [];
  const agent = { agent: "pi", pane_id: env.HERDR_PANE_ID, ...overrides };
  const pi = {
    async exec(command: string, args: string[]) {
      calls.push([command, ...args]);
      return { code: 0, stdout: JSON.stringify({ result: { agent } }), stderr: "", killed: false, truncated: false };
    },
  };
  return { calls, pi };
}

test("first reload supplies only the missing identity below the managed hook sequence", async () => {
  const { calls, pi } = fixture();
  await registerOnReload(pi, reload, ctx, env);
  assert.deepEqual(calls, [
    ["herdr", "agent", "get", "w7:p1"],
    ["herdr", "pane", "report-agent-session", "w7:p1", "--source", "herdr:pi", "--agent", "pi",
      "--seq", "1", "--agent-session-path", "/tmp/a session.jsonl", "--session-start-source", "startup"],
  ]);
  await registerOnReload(pi, reload, { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionFile: () => undefined } }, env);
  assert.deepEqual(calls.at(-1)?.slice(-4), ["--agent-session-id", "test-id", "--session-start-source", "startup"]);
});

test("does not replace another agent, pane, registered session or active hook", async () => {
  for (const agent of [{ agent: "other" }, { pane_id: "w7:p2" }, { agent_session: { source: "herdr:pi" } }, { screen_detection_skipped: true }]) {
    const { calls, pi } = fixture(agent);
    await registerOnReload(pi, reload, ctx, env);
    assert.equal(calls.length, 1);
  }
});

test("only interactive reloads inside Herdr need the compatibility check", async () => {
  const { calls, pi } = fixture();
  await registerOnReload(pi, { ...reload, reason: "startup" }, ctx, env);
  await registerOnReload(pi, reload, { ...ctx, mode: "rpc" }, env);
  await registerOnReload(pi, reload, ctx, { ...env, HERDR_ENV: "0" });
  await registerOnReload(pi, reload, ctx, { ...env, HERDR_SOCKET_PATH: undefined });
  assert.deepEqual(calls, []);
});
