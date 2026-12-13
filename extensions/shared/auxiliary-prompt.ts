import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// modelRegistry.complete bypasses the agent's context hook. Pi dispatches events synchronously;
// pass a callback instead of broadcasting the transcript to every listener.
export function redactAuxiliaryPrompt(pi: Pick<ExtensionAPI, "events">, text: string): string {
  pi.events.emit("secret-env:redact", (redact: (input: string) => string) => {
    text = redact(text);
  });
  return text;
}
