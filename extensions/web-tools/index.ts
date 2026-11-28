import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { removeTempTextFiles } from "./temp.ts";
import { createWebFetchTool } from "./webfetch.ts";
import { createWebSearchRouter, createWebSearchTool } from "./websearch.ts";

export default function webToolsExtension(pi: ExtensionAPI) {
	const searchRouter = createWebSearchRouter();
	pi.registerTool(createWebFetchTool());
	pi.registerTool(createWebSearchTool({ router: searchRouter }));
	// Each session picks its own search provider at random.
	pi.on("session_start", () => searchRouter.startSession());
	// Truncated results point the model at a full-output file; it stays readable for the whole session.
	pi.on("session_shutdown", () => removeTempTextFiles());
}
