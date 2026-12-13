/**
 * secret-env - lets the agent ask for a secret that it never sees.
 *
 * - `request_secret` opens a masked prompt; the typed value becomes an
 *   environment variable for every later bash command, and the model only
 *   learns the variable's name.
 * - Every tool result, and every message sent to the provider, has the value
 *   (raw, JSON-escaped, URL-encoded, or base64) replaced with `[secret:NAME]`.
 * - Values live in memory for this session runtime only; quitting, reloading,
 *   or switching sessions clears them and restores any variable they shadowed.
 * - `/secrets` lists the names; `/secrets set NAME` and `/secrets clear [NAME]`
 *   manage them by hand.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  Text,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { withHerdrDialog } from "../shared/herdr-dialog.ts";
import { Type, type Static } from "typebox";
import {
  MIN_SECRET_LENGTH,
  redactionMarker,
  SecretStore,
  secretNameProblem,
} from "./secrets.ts";

const RequestSecretParams = Type.Object({
  name: Type.String({
    description:
      "Environment variable to set, e.g. GITHUB_TOKEN. Commands read it as $NAME.",
  }),
  reason: Type.String({
    description:
      "One sentence shown to the user: what the secret is and what it will be used for.",
  }),
});

export type RequestSecretInput = Static<typeof RequestSecretParams>;

interface RequestSecretDetails {
  name: string;
  outcome: "stored" | "already-set" | "declined" | "no-ui";
}

type PromptResult = { value: string } | null;

function promptForSecret(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
  reason: string,
  signal: AbortSignal | undefined,
): Promise<PromptResult> {
  return withHerdrDialog(pi, "Secret requested", () => ctx.ui.custom<PromptResult>(
    (tui, theme, _keybindings, done) => {
      let settled = false;
      let tooShort = false;
      const input = new Input();

      function finish(result: PromptResult) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", cancel);
        input.setValue("");
        done(result);
      }
      function cancel() {
        finish(null);
      }

      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) queueMicrotask(cancel);

      input.onSubmit = (value) => {
        if (value.length >= MIN_SECRET_LENGTH) finish({ value });
        else tooShort = true;
      };
      input.onEscape = cancel;

      return {
        render(width: number): string[] {
          const lines: string[] = [];
          const add = (s: string) => lines.push(truncateToWidth(s, width));
          const title = " Secret requested ";
          add(
            theme.fg(
              "accent",
              `─${title}${"─".repeat(Math.max(0, width - title.length - 1))}`,
            ),
          );
          add(` ${theme.fg("text", theme.bold(`$${name}`))}`);
          for (const line of wrapTextWithAnsi(reason, Math.max(10, width - 2))) {
            add(` ${theme.fg("muted", line)}`);
          }
          lines.push("");
          const length = input.getValue().length;
          const dots = "•".repeat(Math.min(length, Math.max(0, width - 6)));
          add(
            ` ${theme.fg("accent", "> ")}${dots}${theme.fg("accent", "▏")}`,
          );
          lines.push("");
          if (tooShort) {
            add(
              theme.fg(
                "warning",
                ` At least ${MIN_SECRET_LENGTH} characters, so redaction does not hide ordinary words.`,
              ),
            );
          }
          add(
            theme.fg(
              "dim",
              " Enter store • Esc decline • the agent sees only the name, never the value",
            ),
          );
          add(theme.fg("accent", "─".repeat(width)));
          return lines;
        },
        invalidate() {},
        handleInput(data: string) {
          tooShort = false;
          input.handleInput(data);
          tui.requestRender();
        },
        dispose() {
          signal?.removeEventListener("abort", cancel);
          input.setValue("");
        },
      };
    },
    { blocked: { kind: "auth", message: `Secret requested: $${name}` } },
  ));
}

export default function secretEnv(pi: ExtensionAPI) {
  const store = new SecretStore();
  const unsubscribe = pi.events.on("secret-env:redact", (apply) => {
    if (typeof apply === "function") apply((text: string) => store.redactText(text));
  });

  pi.registerTool({
    name: "request_secret",
    label: "Request Secret",
    description:
      "Ask the user to type a secret (password, API token, key) into a masked prompt. The value is exported as an environment variable for later bash commands and is never shown to you; output containing it appears as [secret:NAME].",
    promptSnippet:
      "request_secret: Ask the user for a password or token without seeing it; it becomes an environment variable",
    promptGuidelines: [
      "Use request_secret whenever a command needs a password, token, or key the user has not provided; never ask for secrets in chat.",
      "After request_secret succeeds, reference the secret only as \"$NAME\" inside bash commands; do not print, echo, encode, or write it to files.",
    ],
    parameters: RequestSecretParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const reply = (
        text: string,
        outcome: RequestSecretDetails["outcome"],
      ) => ({
        content: [{ type: "text" as const, text }],
        details: { name: params.name, outcome } satisfies RequestSecretDetails,
      });

      const problem = secretNameProblem(params.name);
      if (problem) throw new Error(problem);

      if (store.has(params.name)) {
        return reply(
          `$${params.name} is already set for this session. Use "$${params.name}" in bash commands. If the value is wrong, ask the user to run /secrets clear ${params.name}, then request it again.`,
          "already-set",
        );
      }
      if (ctx.mode !== "tui") {
        return reply(
          "No interactive UI is available, so the user cannot enter a secret. Ask them to export it before starting Pi.",
          "no-ui",
        );
      }

      const shadows = store.shadowsExisting(params.name);
      const result = await promptForSecret(
        pi,
        ctx,
        params.name,
        shadows
          ? `${params.reason}\n(Replaces the existing $${params.name} until the session ends.)`
          : params.reason,
        signal,
      );
      if (!result) {
        return reply(
          `The user declined to provide $${params.name}. Do not ask for it in chat.`,
          "declined",
        );
      }

      store.set(params.name, result.value);
      return reply(
        `$${params.name} is set for this session. Reference it as "$${params.name}" in bash commands. Its value is hidden from you; any output containing it shows ${redactionMarker(params.name)}.`,
        "stored",
      );
    },

    renderCall(args, theme) {
      const name = typeof args.name === "string" ? args.name : "";
      const reason = typeof args.reason === "string" ? args.reason : "";
      return new Text(
        theme.fg("toolTitle", theme.bold("request_secret ")) +
          theme.fg("accent", `$${name}`) +
          (reason ? `\n${theme.fg("dim", `  ${reason}`)}` : ""),
        0,
        0,
      );
    },

    renderResult(result, _options, theme) {
      const details = result.details as RequestSecretDetails | undefined;
      switch (details?.outcome) {
        case "stored":
          return new Text(theme.fg("success", `✓ $${details.name} set`), 0, 0);
        case "already-set":
          return new Text(theme.fg("muted", `$${details.name} already set`), 0, 0);
        case "declined":
          return new Text(theme.fg("warning", "✗ declined"), 0, 0);
        default: {
          const first = result.content[0];
          return new Text(first?.type === "text" ? first.text : "", 0, 0);
        }
      }
    },
  });

  // Persisted tool results: redact before they reach the session file and the model.
  pi.on("tool_result", (event) => {
    const content = store.redactDeep(event.content);
    const structuredContent = store.redactDeep(event.structuredContent);
    const details = store.redactDeep(event.details);
    if (
      content === event.content &&
      structuredContent === event.structuredContent &&
      details === event.details
    ) {
      return undefined;
    }
    return { content, structuredContent, details };
  });

  // Everything else (user `!` commands, older entries): redact each request to the provider.
  pi.on("context", (event) => {
    const messages = store.redactDeep(event.messages);
    return messages === event.messages ? undefined : { messages };
  });

  pi.on("session_shutdown", () => {
    unsubscribe();
    store.clear();
  });

  pi.registerCommand("secrets", {
    description:
      "List session secrets; `set NAME` to add one, `clear [NAME]` to remove",
    getArgumentCompletions(prefix) {
      const items = [
        { value: "set ", label: "set NAME" },
        { value: "clear", label: "clear" },
        ...store
          .names()
          .map((name) => ({ value: `clear ${name}`, label: `clear ${name}` })),
      ];
      const matches = items.filter((item) => item.value.startsWith(prefix));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      const [action, name, ...rest] = args.trim().split(/\s+/).filter(Boolean);

      if (!action) {
        const names = store.names();
        ctx.ui.notify(
          names.length > 0
            ? `Session secrets: ${names.map((n) => `$${n}`).join(", ")}`
            : "No session secrets",
          "info",
        );
        return;
      }

      if (action === "clear" && rest.length === 0) {
        if (name) {
          const deleted = store.delete(name);
          ctx.ui.notify(
            deleted ? `Cleared $${name}` : `$${name} is not a session secret`,
            deleted ? "info" : "warning",
          );
        } else {
          const count = store.names().length;
          store.clear();
          ctx.ui.notify(`Cleared ${count} session secret(s)`, "info");
        }
        return;
      }

      if (action === "set" && name && rest.length === 0) {
        const problem = secretNameProblem(name);
        if (problem) {
          ctx.ui.notify(problem, "error");
          return;
        }
        const result = await promptForSecret(
          pi,
          ctx,
          name,
          "Set by you with /secrets; available to bash commands as an environment variable.",
          undefined,
        );
        if (result) {
          store.set(name, result.value);
          ctx.ui.notify(`$${name} set for this session`, "info");
        }
        return;
      }

      ctx.ui.notify("Usage: /secrets [set NAME | clear [NAME]]", "error");
    },
  });
}
