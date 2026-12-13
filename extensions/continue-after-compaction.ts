import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi continues threshold compactions and retries overflow itself. Injecting a new
// user turn here can replay completed work or expose raw, context-edited history.
export default function checkpoints(pi: ExtensionAPI) {
  pi.registerCommand("checkpoint", {
    description: "Compact into a task checkpoint, or /checkpoint show for the latest summary",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      if (args.trim() === "show") {
        const latest = ctx.sessionManager.getBranch().reverse().find(e => e.type === "compaction");
        if (!latest) return ctx.ui.notify("No checkpoint on this branch.", "info");
        await ctx.ui.editor("Last checkpoint · edits are discarded", latest.summary);
        return;
      }
      if (args.trim()) return ctx.ui.notify("Usage: /checkpoint [show]", "warning");
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return ctx.ui.notify("Wait until Pi is idle.", "warning");
      if (!await ctx.ui.confirm("Create task checkpoint?", "Compact this branch using the current model. No follow-up turn will be sent.")) return;
      ctx.compact({
        customInstructions: "Preserve the goal, constraints, decisions and changed files. Distinguish verified results from assumptions. End with the next unfinished action, or say complete. Do not include secrets.",
        onComplete: () => ctx.ui.notify("Checkpoint saved · /checkpoint show", "info"),
      });
    },
  });
}
