import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import askUser, { type AskUserInput } from "../index.ts";

type Component = { render(width: number): readonly string[]; handleInput(data: string): void };
type ToolDefinition = {
  execute(id: string, params: AskUserInput, signal: AbortSignal | undefined, onUpdate: undefined, ctx: unknown): Promise<{
    content: Array<{ type: string; text: string }>;
    details: { answer: string | null; wasCustom: boolean; cancelled: boolean };
  }>;
};

const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function registerTool(): ToolDefinition {
  let tool: ToolDefinition | undefined;
  // SAFETY: ask_user only calls registerTool at load time.
  askUser({ registerTool: (definition: ToolDefinition) => (tool = definition) } as unknown as ExtensionAPI);
  assert.ok(tool);
  return tool;
}

/** Runs ask_user in a fake TUI and feeds `keys` once the question is on screen. */
async function ask(params: AskUserInput, keys: readonly string[], width = 60) {
  const tool = registerTool();
  const seen: { lines: readonly string[]; options: unknown } = { lines: [], options: undefined };
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => Component, options: unknown) =>
        new Promise((resolve) => {
          seen.options = options;
          const tui = { requestRender() {}, terminal: { rows: 40, columns: width } };
          const component = factory(tui, plainTheme, {}, resolve);
          seen.lines = component.render(width);
          for (const key of keys) component.handleInput(key);
        }),
    },
  };
  const result = await tool.execute("call", params, undefined, undefined, ctx);
  return { result, ...seen };
}

const question: AskUserInput = {
  question: "Which database should the service use?",
  options: [{ label: "Postgres", description: "Relational, already deployed" }, { label: "SQLite" }],
};

test("number keys and Enter select an option", async () => {
  const byNumber = await ask(question, ["2"]);
  assert.equal(byNumber.result.details.answer, "SQLite");
  assert.match(byNumber.result.content[0]?.text ?? "", /selected option 2: SQLite/);

  const byArrow = await ask(question, [DOWN, ENTER]);
  assert.equal(byArrow.result.details.answer, "SQLite");
});

test("Esc dismisses the question and the model is told not to assume an answer", async () => {
  const { result } = await ask(question, [ESCAPE]);
  assert.equal(result.details.cancelled, true);
  assert.match(result.content[0]?.text ?? "", /dismissed/);
});

test("the last option opens an editor for a written answer", async () => {
  const { result } = await ask(question, ["3", ..."MySQL", ENTER]);
  assert.deepEqual([result.details.answer, result.details.wasCustom], ["MySQL", true]);
});

test("pi reports itself blocked on the question while it waits", async () => {
  const { options } = await ask(question, ["1"]);
  assert.deepEqual(options, { blocked: { kind: "question", message: question.question } });
});

test("long questions and descriptions wrap by display width instead of being cut off", async () => {
  const wide = "数据库".repeat(12);
  const { lines } = await ask(
    { question: wide, options: [{ label: "A", description: "word ".repeat(20).trim() }, { label: "B" }] },
    ["1"],
    30,
  );
  const descriptionLines = lines.filter((line) => line.trimStart().startsWith("word"));
  assert.ok(descriptionLines.length > 1, "description wraps onto several lines");
  assert.equal(lines.join("").split("word").length - 1, 20, "no description word is lost");
  assert.ok(lines.filter((line) => line.includes("数据库")).length > 1, "wide question wraps");
});

test("without an interactive UI the model is told to ask in plain text", async () => {
  const tool = registerTool();
  const result = await tool.execute("call", question, undefined, undefined, { mode: "print", ui: {} });
  assert.match(result.content[0]?.text ?? "", /plain text/);
});
