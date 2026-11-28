import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { detectVcs, type RunVcsCommand, type VcsKind } from "./shared/vcs.ts";

const JJ_CHANGES_PROMPT = `Inspect the current Jujutsu repository, then respond with only:

1. A short 1-2 sentence summary of the current working-copy change.
2. A list of changed files with their +/- line counts when available.
3. A total +/- line count at the bottom when available.

Use jj commands, not git commands. Prefer:
- jj st
- jj diff --stat
- jj diff

Keep it concise.`;

const GIT_CHANGES_PROMPT = `Inspect the current Git repository, then respond with only:

1. A short 1-2 sentence summary of the current worktree changes.
2. A list of changed files with their +/- line counts when available.
3. A total +/- line count at the bottom when available.

Use git commands, not jj commands. Prefer:
- git status --short
- git diff --stat HEAD
- git diff HEAD

Keep it concise.`;

export function promptForVcs(vcs: VcsKind) {
  return vcs === "jj" ? JJ_CHANGES_PROMPT : GIT_CHANGES_PROMPT;
}

export function createVcsChanges(run?: RunVcsCommand) {
  return function vcsChanges(pi: ExtensionAPI) {
    pi.registerCommand("changes", {
      description: "Summarize the current VCS changes",
      handler: async (_args, ctx) => {
        const vcs = await detectVcs(ctx.cwd, run);
        if (!vcs) {
          ctx.ui.notify("No jj or Git repository found for /changes.", "warning");
          return;
        }

        const prompt = promptForVcs(vcs);
        if (!ctx.isIdle()) {
          pi.sendUserMessage(prompt, { deliverAs: "followUp" });
          ctx.ui.notify("Queued /changes after the current turn finishes.", "info");
          return;
        }

        pi.sendUserMessage(prompt);
      },
    });
  };
}

export default createVcsChanges();
