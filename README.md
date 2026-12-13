# pi-config

Editable source for Max's Pi coding-agent config. Home Manager links this tree into `~/.pi/agent`.

Agent policy lives in `~/nix-config` at `users/maxpw/files/editable/agents/shared/AGENTS.md`, shared by Pi, Claude Code, and Codex. The `AGENTS.md` here is only for people and agents editing this repo.

## Layout

- `models.json` — custom model providers
- `cloudflare-deployment-blocklist.json` — human-owned deployment policy; agents may deploy anything it does not list
- `extensions/` — global Pi extensions; each package or `.ts` file is the source of truth for the commands and tools it registers
  - `cloudflare-deployment-guard/` blocks agent deployments of the Workers and project paths on the blocklist above, plus every Worker deletion and Alchemy destroy. It is ported from [dmmulroy/.dotfiles](https://github.com/dmmulroy/.dotfiles); its README lists the local adaptations to keep when syncing.
  - `terminal-browser.ts` registers the `browser` tool, which drives `terminal-browser` in a pane beside the conversation through agent-browser commands. Each session opens and keeps its own browser, gets screenshots back as images, and clears the agent-control indicator when the run settles. It refuses to upload `.env` or `auth.json`, and asks before WebMCP page tools that are not declared read-only. It needs `terminal-browser` on `PATH` and a terminal that can split panes, such as Rex.
  - `continue-after-compaction.ts` leaves automatic continuation and overflow retries to Pi. `/checkpoint` requests a structured native compaction after confirmation; `/checkpoint show` displays the latest summary. No raw session replay or extra turn.
  - `session-finder/` adds `/find` (this session) and `/find-all` (every session, SQLite full-text index under `~/.pi/agent/cache/`).
  - `rex-session-context.ts` is Pi's version of the SessionStart hook Rex installs for Claude Code and Codex: inside a Rex pane it adds the output of `rex __internal session-start --agent pi` to the system prompt.
  - `rex-transfer.ts` adds `/transfer [host]`, the Pi half of the Rex action in nix-config (`users/maxpw/files/managed/.config/rex/transfer_pi_session/`) that moves a session and its working tree to another Rex host.
  - `safety-guard.ts` blocks writes to `.env`, `.git`, `.jj`, `node_modules`, `/nix/store`, Pi's `auth.json`, and Wrangler's generated `worker-configuration.d.ts`, and blocks Git hook bypasses. It asks before reading a secrets file through any tool (`read`, `grep`/`ffgrep`, or a bash command such as `cat .env`), and before dangerous shell operations: forced or recursive removes, `find -delete`, `git reset --hard`, `git clean -f`, `sudo`, and piping downloads into a shell. Paths match case-insensitively and through symlinks. It parses bash with the shell walker shared with the Cloudflare guard (`shared/shell-ast.ts`), so reads, quoted text, `sh -c` bodies, and `2>/dev/null` near protected paths are judged by what actually runs.
  - `secret-env/` registers `request_secret`: the agent names an environment variable and a reason, you type the value into a masked prompt, and later bash commands (and `!` commands) read it as `$NAME`. The model only learns the name. Tool results are rewritten before they are saved, and every provider request is rewritten before it is sent, so the value appears as `[secret:NAME]` in its raw, JSON-escaped, URL-encoded, or base64 form. Values need at least 6 characters, stay in memory for the session runtime, and are cleared on quit, `/reload`, or a session switch, restoring any variable they shadowed. `/secrets` lists names; `/secrets set NAME` and `/secrets clear [NAME]` manage them. This stops accidental exposure, not a hostile agent: a command can still send the value somewhere or transform it past the redaction, and full-output temp files and `!` output in the session file keep the raw value.
  - The CLIProxyAPI quota footer reads Fleet's `cliproxy-quota` HTTP service at `quotaUrl` from `~/.config/cliproxyapi/client.json`. The service and `cliproxyapi-util quota` live in the Fleet repository (`services/cliproxy-quota/`), not here.
- `prompts/` — prompt templates
- `themes/` — TUI themes

Local commands:

- `/commands [query]` or Alt+K opens the command palette (five results, at most 68 columns). Search names and descriptions, use ↑↓ to select, Ctrl+S to switch between commands and skills, Tab for details, and Esc to cancel. Enter **inserts** the command into the editor; it never runs it. The five latest palette picks are remembered in memory only. `/commands skill:review` starts in skills.
- `/doctor` checks installed SDK versions, configured npm/Git pins, offline models, CLI availability, commands and the current Herdr hook locally. This is not a provider/authentication test.
- The prompt shows context used on the right, with a circle in narrow panes and `—` when Pi has no reading yet. The footer keeps extension statuses and nonzero cost; throughput appears only while streaming.
- `/context` shows the projected conversation, prompt and active tool sizes, plus session-wide token and cache totals; Tab toggles section totals, f fits the map and arrows scroll. Estimates differ from Pi's reported usage. No probe, transcript copy or extra model call. The map and XML section locator are vendored from [pi-context-view](https://github.com/dimk90/pi-context-view/tree/083695f814ee2ff9373e1e7ff5196cc5c410e139/src) under `extensions/context-view/vendor/` (MIT); keep the local types and do not import upstream capture/probe code.
- `/skills-profile` chooses a per-session profile. Default `all` preserves the normal skill list. `auto` checks project markers on selection and resume; `general`, `frontend`, `infrastructure`, `database`, `research` and `minimal` narrow specialist groups. Explicit overrides take priority. Manual skills remain callable; no skill files change.
- `/review` opens a review branch. Targets: `working`, `jj`, `base main`, `commit SHA`, `pr 123` or `files PATHS`. Agent tool calls are limited to file inspection and the listed diff commands (not a sandbox). `/end-review` returns to the original branch with an optional editable, unsent draft. Based on [Armin Ronacher’s review workflow](https://github.com/mitsuhiko/agent-stuff/blob/0865c849befd2021490679f96a8dee58c84ac857/extensions/review.ts), with its rubric vendored in `extensions/review/` (Apache-2.0). No checkout, automatic edits or publishing.
- `/handoff <goal>` drafts a prompt from Pi's projected conversation, respecting context edits. It starts a new session after you review the draft.
- `/copy-all` copies the branch's user and assistant text; `/save-md <name>` saves the latest response as Markdown.
- `/cf-paste <file>`, `/cf-paste-last`, `/cf-review <file>`, `/cf-review-last`, and `/publish-last [1d|7d|30d|90d|never]` upload Markdown to CF Paste; the review variants go through Plannotator first.
- `/changes` summarizes the working-copy changes with jj or Git.
- `/sessions [filter]` shows the 200 most recent indexed sessions on this host. Enter focuses a matching live Herdr pane or asks before loading a saved session. `/resume` remains native. `/find` and `/find-all` search sessions; `/transfer [host]` moves this session to another Rex host.
- `/toggle-skills` and `/worktrees` manage skills and linked Git worktrees. Skills are installed read-only, so `/toggle-skills` never edits `SKILL.md`: it saves agent-invocable/manual-only overrides by skill name in `~/.pi/agent/skill-toggle.json` (host-local, untracked) and applies them to the prompt's skill list on each run. Manual-only skills stay available as `/skill:name`.

Herdr uses its bundled `herdr-agent-state.ts` hook, not the spinner text. `herdr-reload.ts` registers a missing session identity if the hook is first loaded by `/reload` (Herdr 0.9.5 ignores `reload` as an initial start). Only the bundled hook reports lifecycle state. To update from this checkout use `PI_CODING_AGENT_DIR="$PWD" herdr integration install pi` and review the diff. Wrap agent approval dialogs with `withHerdrDialog` using a non-sensitive label; keep Pi’s own OSC 7501 dialog options for Rex. The worktree manager targets repositories using the canonical `.bare` plus linked-checkout layout. Its creation helper is bundled under `extensions/pi-worktrees/scripts/`.

Skills are linked by Home Manager from `nix-config/modules/agent-tools/skills.nix`.

Do not commit `auth.json`, sessions, `.env`, or package caches.

Pi's `settings.json` (defaults, enabled models, installed Pi packages) lives in `nix-config` at `users/maxpw/files/editable/agents/pi/settings.json`, linked into `~/.pi/agent` so Pi's own changes land there. Plannotator comes from `npm:@plannotator/pi-extension` in it. Start a plan-mode session with `pi --plan`.

MCP servers are declared in `nix-config` (`modules/agent-tools/home.nix`), which writes `~/.pi/agent/mcp.json` and registers the same servers for Claude Code and Codex. Computer use goes through the `computer` server: `fleet computer joyce`, which is `cua-driver mcp` on Joyce itself and the same server over SSH from any other host. It has a 60-second request timeout and uses deferred exposure: `tool_search` discovers tools and declares them when needed, rather than putting the entire computer API into every coding prompt. Pi's normal tool permission pipeline applies to MCP calls, including nested codemode calls.

The `executor` MCP server keeps the default codemode exposure. Server descriptions make both servers discoverable before they connect.

## Pi v1 defaults and development

- Model selection and Ctrl+P cycling follow the linked `settings.json`, not this checkout. `/doctor` checks explicit CLIProxyAPI selections against the startup fallback, including GPT-6.3 Astra.
- Keep all four Pi SDK pins and `bun.lock` in sync with the runtime (1.10.0). Root extensions and tests are included by glob; the offline smoke test checks actual extension discovery.
- `defaultTools` adds `codemode` and `tool_search` without replacing the normal file and shell tools. Codemode remains available even when no MCP server connects; its default `on` mode keeps direct tools available too.
- `quietStartup: "header"` keeps version/key hints and hides the repetitive resource listing. Fullscreen comes from Pi v1's default; the custom Catppuccin theme remains selected.
- There is no in-process subagent extension. Use the shared host-aware delegation policy for Herdr and Rex. Fleet owns cross-host agent operations, not this dashboard.
- CLIProxyAPI discovery never blocks startup. Pi starts from the catalog last persisted in `models-store.json` and fetches the live catalog in its background refresh, persisting it for the next launch; new proxy models therefore appear from the following start. A host without `~/.config/cliproxyapi/client.json` (or the `CLIPROXYAPI_*` variables) gets no CLIProxyAPI provider and one warning instead of a failed extension. Only the existing GPT-5.6 Sol Fast alias rewrites requests to the priority tier; newer Sol models are not assumed to support it.

Normal checks do not call provider APIs or require live credentials.

## Apply

```bash
bun install --frozen-lockfile
bun run check
```

Inside a running Pi session, `/reload` picks up installed resources.
