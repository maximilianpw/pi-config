import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Pi's OSC dialog status is separate from the event Herdr's bundled extension consumes. */
export async function withHerdrDialog<T>(pi: Pick<ExtensionAPI, "events">, label: string, show: () => Promise<T>): Promise<T> {
  pi.events.emit("herdr:blocked", { active: true, label });
  try {
    return await show();
  } finally {
    pi.events.emit("herdr:blocked", { active: false });
  }
}
