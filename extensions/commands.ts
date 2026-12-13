import type { ExtensionAPI, ExtensionContext, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter, fuzzyMatch, Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type AutocompleteItem, type AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { dashboardFrame } from "./shared/dashboard-frame.ts";

const examples = new Map([
  ["review", "pr 123"], ["handoff", "finish the migration"], ["find-all", "auth"],
  ["sessions", "pi-config"], ["context", "sections"], ["checkpoint", "show"],
  ["skills-profile", "auto"], ["restack", "plan-only"], ["save-md", "notes"],
  ["secrets", "set API_KEY"], ["thinking", "high"], ["plannotator-annotate", "README.md"],
]);

function origin(command: SlashCommandInfo) {
  if (command.source === "skill") return "Skill";
  if (command.source === "prompt") return "Prompt";
  return command.sourceInfo.origin === "package" ? "Package" : "Local";
}

function category(name: string, source: string) {
  if (source === "Skill") return "Skills";
  if (/^(review|end-review|changes|worktrees|restack|plannotator-)/.test(name)) return "Code";
  if (/^(session|find|resume|tree|new|clone|fork|name|transfer|handoff|compact|checkpoint|context)/.test(name)) return "Sessions";
  if (/^(cf-|copy|save-md|publish|export|import|share)/.test(name)) return "Sharing";
  if (/^(model|scoped-models|thinking|login|logout|pi-claude-)/.test(name)) return "Models";
  return "Tools";
}

function clean(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
}

export function commandCatalog(registered: SlashCommandInfo[], suggestions: AutocompleteItem[]) {
  const commands = new Map<string, { name: string; description: string; source: string; group: string }>();
  function add(name: string, description: string | undefined, source: string) {
    if (!name || name === "commands" || commands.has(name) || /[\s\x00-\x1f\x7f-\x9f]/.test(name)) return;
    commands.set(name, { name, description: clean(description ?? ""), source, group: category(name, source) });
  }
  for (const command of registered) add(command.name, command.description, origin(command));
  // pi.getCommands() omits built-ins. Query Pi's own slash completer rather than copying its list.
  for (const item of suggestions) add(item.value, item.description, "Built-in");
  return [...commands.values()];
}

type Command = ReturnType<typeof commandCatalog>[number];

export function searchCommands(commands: Command[], query: string, skills: boolean, recent: string[]) {
  const pool = commands.filter(command => (command.source === "Skill") === skills);
  const text = query.trim().replace(/^\//, "").toLowerCase();
  if (text) {
    // Match descriptions word by word so a long skill paragraph doesn't match almost every query.
    const terms = text.split(/\s+/);
    const searchable = (c: Command) => `${c.name} ${c.description} ${c.group} ${c.source}`;
    const matches = pool.filter(c => {
      const words = searchable(c).split(/\s+/);
      return terms.every(term => words.some(word => fuzzyMatch(term, word).matches));
    });
    return fuzzyFilter(matches, text, searchable, c => c.name.toLowerCase() === text ? -100 : 0);
  }
  const rank = (name: string) => recent.includes(name) ? recent.indexOf(name) : recent.length;
  return pool.sort((a, b) => rank(a.name) - rank(b.name) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

async function pick(ctx: ExtensionContext, commands: Command[], query: string, recent: string[]) {
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const input = new Input({ prompt: "", placeholder: "Search…", placeholderStyle: s => theme.fg("dim", s) });
    let skills = /^\/?skill:/.test(query);
    input.setValue(query.replace(/^\/?skill:/, ""));
    let cursor = 0;
    let details = false;
    const search = () => searchCommands(commands, input.getValue(), skills, recent);
    const labelFor = (command: Command) => skills ? command.name.slice("skill:".length) : "/" + command.name;
    let hits = search();
    return {
      get focused() { return input.focused; },
      set focused(value: boolean) { input.focused = value; },
      invalidate() { input.invalidate(); },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "alt+k")) return done(undefined);
        if (matchesKey(data, "enter")) {
          if (hits[cursor]) done(hits[cursor].name);
          return;
        }
        if (keys.matches(data, "tui.select.up")) cursor = Math.max(0, cursor - 1);
        else if (keys.matches(data, "tui.select.down")) cursor = Math.max(0, Math.min(cursor + 1, hits.length - 1));
        else if (matchesKey(data, "tab")) details = !details;
        else {
          if (matchesKey(data, "ctrl+s")) skills = !skills;
          else input.handleInput(data);
          hits = search();
          cursor = 0;
          details = false;
        }
        tui.requestRender();
      },
      render(width) {
        const inner = Math.max(1, width - 4);
        const rows = Math.max(1, Math.min(5, tui.terminal.rows - 6));
        const title = theme.fg("accent", skills ? "Skills › " : "Commands › ");
        const count = theme.fg("dim", ` ${hits.length ? cursor + 1 : 0}/${hits.length}`);
        const box = input.render(Math.max(1, inner - visibleWidth(title + count)))[0];
        const body: string[] = [];
        const current = hits[cursor];
        if (!current) body.push(theme.fg("muted", "No matches"));
        else if (details) {
          const example = examples.get(current.name);
          const meta = skills ? "" : theme.fg("dim", ` · ${current.group} · ${current.source}`);
          body.push(theme.fg("accent", "/" + current.name) + meta);
          if (example) body.push(theme.fg("muted", `Example: /${current.name} ${example}`));
          body.push(...wrapTextWithAnsi(current.description, inner));
        } else {
          const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), hits.length - rows));
          const visible = hits.slice(start, start + rows);
          const labelWidth = Math.min(Math.floor(inner * 0.48), Math.max(...hits.map(c => visibleWidth(labelFor(c)))));
          for (const command of visible) {
            const selected = current === command;
            const prefix = selected ? "› " : "  ";
            const label = labelFor(command);
            const name = inner < 36 ? label : truncateToWidth(label, labelWidth, "…", true);
            const group = recent.includes(command.name) && !input.getValue() ? "Recent" : command.group;
            const suffix = !skills && inner >= 54 ? `  ${group.padStart(8)}` : "";
            const desc = inner < 36 ? "" : "  " + truncateToWidth(command.description, inner - labelWidth - suffix.length - 4, "…", true);
            body.push((selected ? theme.fg("accent", prefix + name) : prefix + name) + theme.fg("muted", desc) + theme.fg("dim", suffix));
          }
        }
        while (body.length < rows) body.push("");
        const toggle = skills ? "commands" : "skills";
        const tab = details ? "list" : "info";
        const hint = inner >= 60 ? `↑↓ move · Enter insert · Tab ${tab} · Ctrl+S ${toggle} · Esc close`
          : inner >= 37 ? `↵ insert  Tab ${tab}  ^S ${toggle}  Esc` : `^S ${toggle}  Tab  Esc`;
        return dashboardFrame(theme, width, [title + box + count, ...body.slice(0, rows), theme.fg("dim", hint)]);
      },
    };
  }, { overlay: true, overlayOptions: { width: 68, margin: 1, maxHeight: 9 } });
}

export default function commandPalette(pi: ExtensionAPI) {
  let provider: AutocompleteProvider | undefined;
  let recent: string[] = [];
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.addAutocompleteProvider(current => {
      provider = current;
      return current;
    });
  });

  async function open(query: string, ctx: ExtensionContext) {
    if (ctx.mode !== "tui") return;
    const draft = ctx.ui.getEditorText();
    if (draft && !/^\/[\w:-]*$/.test(draft)) return ctx.ui.notify("Clear the draft before inserting a command.", "info");
    const slash = await provider?.getSuggestions(["/"], 0, 1, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    const commands = commandCatalog(pi.getCommands(), slash?.prefix === "/" ? slash.items : []);
    const name = await pick(ctx, commands, query || draft.slice(1), recent);
    if (!name || ctx.ui.getEditorText() !== draft) return;
    ctx.ui.setEditorText(`/${name} `);
    recent = [name, ...recent.filter(n => n !== name)].slice(0, 5);
  }

  pi.registerCommand("commands", { description: "Find a command or skill and insert it without running it", handler: open });
  pi.registerShortcut("alt+k", { description: "Open command palette", handler: ctx => open("", ctx) });
}
