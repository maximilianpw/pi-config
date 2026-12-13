import assert from "node:assert/strict";
import test from "node:test";

import { redactAuxiliaryPrompt } from "../../shared/auxiliary-prompt.ts";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import secretEnv, { type RequestSecretInput } from "../index.ts";
import { SecretStore, secretNameProblem } from "../secrets.ts";

type Component = { render(width: number): readonly string[]; handleInput(data: string): void };
type ToolResult = { content: Array<{ type: string; text: string }>; details: { outcome: string } };
type ToolDefinition = {
  execute(id: string, params: RequestSecretInput, signal: AbortSignal | undefined, onUpdate: undefined, ctx: unknown): Promise<ToolResult>;
};
type Handler = (event: Record<string, unknown>, ctx?: unknown) => unknown;

const SECRET = "hunter2-correct-horse";
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function load() {
  let tool: ToolDefinition | undefined;
  const handlers = new Map<string, Handler>();
  // SAFETY: the test API implements only the registration methods secret-env calls at load time.
  const events = createEventBus();
  const statuses: unknown[] = [];
  events.on("herdr:blocked", (state) => { statuses.push(state); });
  secretEnv({
    events,
    registerTool: (definition: ToolDefinition) => (tool = definition),
    registerCommand: () => {},
    on: (event: string, handler: Handler) => handlers.set(event, handler),
  } as unknown as ExtensionAPI);
  assert.ok(tool);
  return { tool, handlers, events, statuses };
}

/** Runs request_secret in a fake TUI, typing `keys` into the masked prompt. */
async function request(tool: ToolDefinition, name: string, keys: readonly string[]) {
  const screens: string[] = [];
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component) =>
        new Promise((resolve) => {
          const component = factory({ requestRender() {} }, plainTheme, undefined, resolve);
          for (const key of keys) {
            component.handleInput(key);
            screens.push(component.render(80).join("\n"));
          }
        }),
    },
  };
  const result = await tool.execute("call-1", { name, reason: "Log in to the registry" }, undefined, undefined, ctx);
  return { result, screens };
}

test("a typed secret is exported, masked on screen, and redacted from tool output and context", async () => {
  const name = "SECRET_ENV_TEST_TOKEN";
  const { tool, handlers, events, statuses } = load();
  try {
    const { result, screens } = await request(tool, name, [`\x1b[200~${SECRET}\x1b[201~`, "\r"]);

    assert.equal(result.details.outcome, "stored");
    assert.equal(process.env[name], SECRET);
    assert.deepEqual(statuses, [{ active: true, label: "Secret requested" }, { active: false }]);
    assert.equal(redactAuxiliaryPrompt({ events }, SECRET), `[secret:${name}]`);
    assert.ok(!JSON.stringify(result).includes(SECRET));
    assert.ok(screens.every((screen) => !screen.includes(SECRET)));
    assert.match(screens[0] ?? "", /•{10}/);

    const toolResult = handlers.get("tool_result")?.({
      content: [{ type: "text", text: `token=${SECRET}\nbasic=${Buffer.from(SECRET).toString("base64")}` }],
      structuredContent: { output: `"${SECRET}"` },
      details: {},
    }) as { content: Array<{ text: string }>; structuredContent: { output: string } };
    assert.equal(toolResult.content[0]?.text, `token=[secret:${name}]\nbasic=[secret:${name}]`);
    assert.equal(toolResult.structuredContent.output, `"[secret:${name}]"`);

    const untouched = { content: [{ type: "text", text: "nothing here" }], structuredContent: undefined, details: {} };
    assert.equal(handlers.get("tool_result")?.(untouched), undefined);

    const context = handlers.get("context")?.({
      messages: [{ role: "bashExecution", command: `echo $${name}`, output: `${SECRET}\n` }],
    }) as { messages: Array<{ output: string }> };
    assert.equal(context.messages[0]?.output, `[secret:${name}]\n`);

    const again = await request(tool, name, []);
    assert.equal(again.result.details.outcome, "already-set");
  } finally {
    handlers.get("session_shutdown")?.({});
  }
  assert.equal(process.env[name], undefined);
});

test("a value too short to redact keeps the prompt open; declining stores nothing", async () => {
  const name = "SECRET_ENV_TEST_DECLINED";
  const { tool } = load();
  const { result, screens } = await request(tool, name, ["abc", "\r", "\x1b"]);
  assert.match(screens[1] ?? "", /At least 6 characters/);
  assert.equal(result.details.outcome, "declined");
  assert.equal(process.env[name], undefined);
});

test("reserved and malformed names are refused", async () => {
  for (const name of ["PATH", "path", "PI_MODEL", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "1TOKEN", "A-B", ""]) {
    assert.ok(secretNameProblem(name), name);
  }
  assert.equal(secretNameProblem("GITHUB_TOKEN"), undefined);
  const { tool } = load();
  await assert.rejects(tool.execute("call", { name: "PATH", reason: "x" }, undefined, undefined, { mode: "tui" }));
});

test("replacing a previously absent variable never restores an unmasked secret", () => {
  const env = {};
  const store = new SecretStore(env);
  store.set("TEST_VAR", "mock-first");
  store.set("TEST_VAR", "mock-second");
  store.clear();
  assert.deepEqual(env, {});
});

test("clearing restores a shadowed variable", () => {
  const env: NodeJS.ProcessEnv = { API_KEY: "original" };
  const store = new SecretStore(env);
  assert.equal(store.shadowsExisting("API_KEY"), true);
  store.set("API_KEY", "first-secret");
  store.set("API_KEY", "second-secret");
  assert.equal(env.API_KEY, "second-secret");
  assert.equal(store.redactText("first-secret second-secret"), "first-secret [secret:API_KEY]");
  store.clear();
  assert.equal(env.API_KEY, "original");
  assert.equal(store.redactText("second-secret"), "second-secret");
});

test("overlapping secrets redact the longer value whole", () => {
  const store = new SecretStore({});
  store.set("SHORT", "abcdef");
  store.set("LONG", "abcdefghij");
  assert.equal(store.redactText("abcdefghij abcdef"), "[secret:LONG] [secret:SHORT]");
  assert.throws(() => store.set("TINY", "test"));
});
