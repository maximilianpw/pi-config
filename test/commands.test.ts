import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticSourceInfo, type ExtensionAPI, type ExtensionContext, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import commandPalette, { commandCatalog, searchCommands } from "../extensions/commands.ts";

const local = createSyntheticSourceInfo("<fixture>", { source: "fixture" });
const registered: SlashCommandInfo[] = [
  { name: "review", description: "Inspect the current diff", source: "extension", sourceInfo: local },
  { name: "commands", source: "extension", sourceInfo: local },
  { name: "review:1", description: "Open the browser", source: "extension", sourceInfo: { ...local, origin: "package" } },
  { name: "restack", description: "Split commits", source: "prompt", sourceInfo: local },
  { name: "skill:reviewer", description: "Review a change", source: "skill", sourceInfo: local },
];
const builtin = { name: "model", description: "Select model" };

test("merges live commands with autocomplete, preserving aliases, origin and recent picks", () => {
  const commands = commandCatalog(registered, [
    { value: "review", label: "review" }, { value: "model", label: "model" },
    { value: "bad\nname", label: "bad" },
  ]);
  assert.deepEqual(commands.map(c => [c.name, c.source]), [
    ["review", "Local"], ["review:1", "Package"], ["restack", "Prompt"], ["skill:reviewer", "Skill"], ["model", "Built-in"],
  ]);
  const find = (query: string) => searchCommands(commands, query, false, ["model"]).map(c => c.name);
  assert.equal(find("")[0], "model");
  assert.equal(find("/review")[0], "review");
  assert.deepEqual(find("brwsr"), ["review:1"]);
  assert.deepEqual(find("split commits"), ["restack"]);
  assert.deepEqual(find("reviewer"), []);
  assert.deepEqual(searchCommands(commands, "", true, []).map(c => c.name), ["skill:reviewer"]);
});

test("compact palette inserts but never submits; skills and details reuse the same rows", async () => {
  const autocomplete = new CombinedAutocompleteProvider([builtin, ...registered], "/fixture");
  let draft = "";
  let open!: (query: string, ctx: ExtensionContext) => Promise<void>;
  let shortcut!: (ctx: ExtensionContext) => Promise<void>;
  let start!: (event: unknown, ctx: ExtensionContext) => void;
  let steps: (panel: Component) => void;
  const terminal = { rows: 24 };
  // SAFETY: this fixture implements only the registration, autocomplete and editor surfaces used by the palette.
  commandPalette({
    on(_event: string, handler: typeof start) { start = handler; },
    registerCommand(name: string, c: { handler: typeof open }) { assert.equal(name, "commands"); open = c.handler; },
    registerShortcut(key: string, c: { handler: typeof shortcut }) { assert.equal(key, "alt+k"); shortcut = c.handler; },
    getCommands: () => registered,
  } as unknown as ExtensionAPI);
  const ctx = {
    mode: "tui",
    ui: {
      getEditorText: () => draft,
      setEditorText: (text: string) => { draft = text; },
      notify() {},
      addAutocompleteProvider(factory: (current: typeof autocomplete) => unknown) { assert.equal(factory(autocomplete), autocomplete); },
      custom(factory: (...args: unknown[]) => Component, options: { overlay: boolean; overlayOptions: { width: number } }) {
        assert.ok(options.overlay && options.overlayOptions.width <= 68);
        const theme = { fg: (_: string, s: string) => s };
        let closed = false;
        let result: string | undefined;
        const panel = factory({ terminal, requestRender() {} }, theme, getKeybindings(), (value?: string) => { result = value; closed = true; });
        steps(panel);
        assert.ok(closed);
        return Promise.resolve(result);
      },
    },
  } as unknown as ExtensionContext;
  start({}, ctx);
  steps = panel => {
    const render = (width: number) => {
      const lines = panel.render(width);
      assert.ok(lines.length <= 9 && lines.every(l => visibleWidth(l) <= width));
      return lines.join("\n");
    };
    assert.doesNotMatch(render(68), /reviewer/);
    panel.handleInput?.("\t");
    assert.match(render(68), /Example: \/review pr 123/);
    panel.handleInput?.("\x13");
    assert.match(render(44), /Skills .*\n.*reviewer/);
    terminal.rows = 9;
    assert.equal(panel.render(32).length, 7);
    panel.handleInput?.("\r");
  };
  await open("review", ctx);
  assert.equal(draft, "/skill:reviewer ");
  steps = () => assert.fail("must not overwrite a nonempty editor");
  await shortcut(ctx);
  assert.equal(draft, "/skill:reviewer ");
  draft = "/mod";
  steps = panel => panel.handleInput?.("\x1b");
  await shortcut(ctx);
  assert.equal(draft, "/mod");
  steps = panel => panel.handleInput?.("\r");
  await shortcut(ctx);
  assert.equal(draft, "/model ");
  draft = "";
  steps = panel => {
    assert.match(panel.render(68).join("\n"), /› \/model +Select model +Recent/);
    panel.handleInput?.("\x1b[B");
    panel.handleInput?.("\r");
  };
  await shortcut(ctx);
  assert.equal(draft, "/restack ");
});
