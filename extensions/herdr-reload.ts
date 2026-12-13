import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";

// Herdr 0.9.5 doesn't recognize "reload" as the first session start. When the
// hook was installed mid-session, its state reports wait for that identity.
export async function registerOnReload(
  pi: Pick<ExtensionAPI, "exec">,
  event: SessionStartEvent,
  ctx: Pick<ExtensionContext, "mode"> & {
    sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getSessionId">;
  },
  env: NodeJS.ProcessEnv,
) {
  const pane = env.HERDR_PANE_ID;
  if (event.reason !== "reload" || ctx.mode !== "tui" || env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH || !pane) return;

  const result = await pi.exec("herdr", ["agent", "get", pane], { timeout: 1500 });
  if (result.code !== 0) return;
  const agent = JSON.parse(result.stdout)?.result?.agent;
  if (agent?.pane_id !== pane || agent.agent !== "pi" || agent.agent_session != null || agent.screen_detection_skipped) return;

  const file = ctx.sessionManager.getSessionFile();
  const ref = file && isAbsolute(file)
    ? ["--agent-session-path", file]
    : ["--agent-session-id", ctx.sessionManager.getSessionId()];
  // Use only the first sequence slot, below the managed hook's timestamp-based
  // counter. Never publish state or supersede a newer report in a race.
  await pi.exec("herdr", ["pane", "report-agent-session", pane, "--source", "herdr:pi",
    "--agent", "pi", "--seq", "1", ...ref, "--session-start-source", "startup"], { timeout: 1500 });
}

export default function herdrReload(pi: ExtensionAPI) {
  pi.on("session_start", async (event, ctx) => {
    try {
      await registerOnReload(pi, event, ctx, process.env);
    } catch {
      // A missing CLI or unavailable server must not prevent Pi from reloading.
    }
  });
}
