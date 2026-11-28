import {
  copyToClipboard,
  type ExtensionAPI,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

function textFromContent(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .map((block) => {
      if (!block || typeof block !== "object" || !("type" in block)) return "";
      if (
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        return block.text;
      }
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** One `ROLE:\ntext` section per user or assistant message with text on the branch. */
export function conversationSections(branch: readonly SessionEntry[]): string[] {
  return branch
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message)
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role,
      content: textFromContent(message.content).trim(),
    }))
    .filter(({ content }) => content)
    .map(({ role, content }) => `${role.toUpperCase()}:\n${content}`);
}

export default function copyAll(pi: ExtensionAPI) {
  pi.registerCommand("copy-all", {
    description:
      "Copy all previous user and assistant messages in this thread to the clipboard",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();

      const sections = conversationSections(ctx.sessionManager.getBranch());

      if (sections.length === 0) {
        ctx.ui.notify("No user or assistant messages to copy", "info");
        return;
      }

      await copyToClipboard(sections.join("\n\n---\n\n"));
      ctx.ui.notify(`Copied ${sections.length} messages to clipboard`, "info");
    },
  });
}
