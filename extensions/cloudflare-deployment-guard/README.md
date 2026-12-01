# Cloudflare deployment guard

Pi extension that blocks agent `bash` commands which deploy Cloudflare Workers or Alchemy stacks listed in
the repository-root `cloudflare-deployment-blocklist.json` (never edited by the agent), every Worker
deletion and Alchemy destroy, and agent writes to that file. Every other deployment is allowed.

```json
{
  "version": 1,
  "paths": [{ "path": "~/Local/stocket", "stages": ["production"] }],
  "workers": [{ "name": "billing-api" }]
}
```

- `paths` block deployments of projects inside a directory tree: the Wrangler config, cf Build Output, or
  Alchemy entrypoint, or the directory the deploy runs from. The same tree in another git worktree of
  that repository matches too. Paths must be absolute or start with `~/`, `$HOME/`, or `${HOME}/`.
- `workers` block a Worker by its Cloudflare name, wherever it is deployed from.
- `stages` lists the Alchemy stages or Wrangler/cf environments to block (`default` is Wrangler's
  top-level environment). Omit it to block every stage.

Ported from [dmmulroy/.dotfiles](https://github.com/dmmulroy/.dotfiles/tree/main/home/.pi/agent/extensions/cloudflare-deployment-guard)
at `b20510f`. To update, copy the upstream files over this directory, then reapply the local adaptations
below; `test/local-adaptations.test.ts` fails if one is lost.

## Local adaptations

- The policy is a blocklist instead of upstream's allowlist (`policy.ts`, `evaluate.ts`), because most
  projects here are safe to deploy. Upstream's repository exemption and Alchemy stack-name resolution
  are gone with it; uncertain resolutions are allowed where no entry can apply (see Decisions).
- `policy.ts`: blocked paths may start with `~/`, `$HOME/`, or `${HOME}/`, because the policy is
  committed to a public repository.
- `policy.ts`: on macOS and Windows the policy file name and path compare case-insensitively.
- `policy.ts`: `git checkout`, `restore`, `rm`, and `mv` naming the policy count as mutations, because the
  policy is tracked in git here.
- `shell-ast.ts` lives in `extensions/shared/`, because `safety-guard.ts` uses the same walker; its
  `sh-syntax` dependency is declared in the root `package.json`.
- `package-scripts.ts`: only pnpm and Vite+ read `pnpm-workspace.yaml`; npm, yarn, and bun use
  `package.json` workspaces even when both exist.

## How a command is decided

1. `../shared/shell-ast.ts` parses the command with mvdan/sh (`sh-syntax`, WASM) and walks every simple command that
   runs, in execution order, tracking the working directory (`cd`, `pushd`), exported variables, shell
   variables (`D=apps/api; cd $D`), `set -a`, and `source`. Heredoc bodies, quoted strings, and redirect
   targets are data; they are parsed as commands only when fed to a shell (`bash -c`, `sh <<EOF`, `eval`).
2. `evaluate.ts` classifies each command after stripping wrappers (`env`, `sudo`, `timeout`, `xargs`,
   `find -exec`, `doppler run --`):
   - Wrangler / cf / Alchemy, directly or through `npx`, `pnpm exec`, `vp exec`, … (`deploy-commands.ts`):
     `--help`/`--version` and dry runs pass; deploys resolve their Worker or Alchemy project and stage.
   - Package tasks (`package-scripts.ts`): `npm run`, `pnpm <script>`, `yarn [workspace]`, `bun run`,
     `vp run`/`vpr`. Runner built-ins (`vp test`, `pnpm install`, `pnpm deploy`) are not scripts. The
     script or Vite+ task command is evaluated recursively, with appended arguments.
   - Nested shells and shell script files are evaluated recursively; `node script.ts` is checked for
     code that spawns a deploy.
3. `policy.ts` checks the resolved target (Worker name and environment, or Alchemy entrypoint and stage)
   against the blocklist.

## Decisions

- **Definite denials** (a blocklisted target; destroy/delete, including `alchemy destroy --dry-run`;
  policy writes; a policy changed mid-session) always block.
- **Uncertain resolutions** (dynamic deploy arguments, `CLOUDFLARE_ENV`/`STAGE` from `source` or a
  secrets wrapper, a script piped into a shell, an unresolvable deploy-named task) are allowed when no
  entry can apply where the command runs: there are no `workers` entries and no blocked path overlaps
  that directory's repository (any worktree) or the directory itself. Otherwise they ask the user with
  `ctx.ui.confirm` in interactive sessions and block in headless ones. The check uses the directory of
  the innermost command, so `cd` into a blocked repository still asks.
- Resolution failures for tasks whose name does not contain `deploy`/`destroy` are ignored.
- A blocked path that does not exist is kept; it blocks nothing until the directory appears.
- The policy's content hash is recorded at `session_start`; a change during the session needs the user's
  confirmation before it is trusted.

## Checks

```bash
bun run check                          # typecheck + tests
bun run replay-sessions -- --show-blocks           # re-run every recorded block in ~/.pi/agent/sessions
bun run replay-sessions -- --strict --show-blocks  # same, against a policy that blocks every deployment
```

`test/false-positive-regressions.test.ts` holds minimized reproductions of the false positives found by
auditing real sessions. Never commit replay output: session commands can contain private content.
