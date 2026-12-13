import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { createTpsTracker } from "../extensions/tps-tracker.ts";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function assistantMessage(
  usage: Partial<AssistantMessage["usage"]> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "openai",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
      ...usage,
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

function setupTracker() {
  let currentTime = 0;
  const statuses: Array<string | undefined> = [];
  const handlers = new Map<string, EventHandler>();
  const recordingApi = {
    on(eventName: string, handler: EventHandler) {
      handlers.set(eventName, handler);
    },
  };
  // SAFETY: createTpsTracker only uses ExtensionAPI.on; recordingApi implements that operation and records every registered handler.
  const pi = recordingApi as unknown as ExtensionAPI;
  // SAFETY: the tracker only reads hasUI, ui.theme.fg, and ui.setStatus from the event context.
  const ctx = {
    hasUI: true,
    ui: {
      theme: {
        fg: (_color: string, text: string) => text,
      },
      setStatus: (_key: string, text: string | undefined) => {
        statuses.push(text);
      },
    },
  } as unknown as ExtensionContext;

  createTpsTracker({ now: () => currentTime, liveUpdateIntervalMs: 0 })(pi);

  return {
    statuses,
    setTime(value: number) {
      currentTime = value;
    },
    emit(eventName: string, event: unknown) {
      const handler = handlers.get(eventName);
      assert.ok(handler, `Missing ${eventName} handler`);
      return handler(event, ctx);
    },
  };
}

function startStep(tracker: ReturnType<typeof setupTracker>, at: number) {
  tracker.setTime(at);
  tracker.emit("message_start", { message: assistantMessage() });
  tracker.emit("message_update", {
    message: assistantMessage(), assistantMessageEvent: { type: "thinking_start" },
  });
}

function streamText(tracker: ReturnType<typeof setupTracker>, at: number, characters: number) {
  tracker.setTime(at);
  tracker.emit("message_update", {
    message: assistantMessage(), assistantMessageEvent: { type: "text_delta", delta: "x".repeat(characters) },
  });
}

test("live throughput excludes reasoning tokens and tool time but includes reasoning time", () => {
  const tracker = setupTracker();
  tracker.emit("agent_start", {});
  startStep(tracker, 200);
  tracker.setTime(1_200);
  tracker.emit("message_end", { message: assistantMessage({ output: 30, reasoning: 10 }) });
  startStep(tracker, 5_100);
  streamText(tracker, 7_100, 120);
  assert.equal(tracker.statuses.at(-1), "~16.7 tok/s");
  tracker.emit("message_end", { message: assistantMessage({ output: 40 }) });
  assert.equal(tracker.statuses.at(-1), undefined);
});

test("does not show a placeholder or count thinking characters", () => {
  const tracker = setupTracker();
  tracker.emit("agent_start", {});
  startStep(tracker, 200);
  tracker.setTime(1_000);
  tracker.emit("message_update", {
    message: assistantMessage(), assistantMessageEvent: { type: "thinking_delta", delta: "x".repeat(400) },
  });
  assert.equal(tracker.statuses.at(-1), undefined);
  streamText(tracker, 1_200, 40);
  assert.equal(tracker.statuses.at(-1), "~10.0 tok/s");
});

test("includes reasoning-only stream time in the aggregate denominator", () => {
  const tracker = setupTracker();
  tracker.emit("agent_start", {});
  startStep(tracker, 200);
  tracker.setTime(1_200);
  tracker.emit("message_end", { message: assistantMessage({ output: 20, reasoning: 20 }) });
  startStep(tracker, 2_100);
  streamText(tracker, 3_100, 80);
  assert.equal(tracker.statuses.at(-1), "~10.0 tok/s");
});

test("keeps continuation steps until settlement, clears the rate and resets the next operation", () => {
  const tracker = setupTracker();
  tracker.emit("agent_start", {});
  startStep(tracker, 200);
  tracker.setTime(1_200);
  tracker.emit("message_end", { message: assistantMessage({ output: 10 }) });
  tracker.emit("agent_start", {});
  startStep(tracker, 2_100);
  streamText(tracker, 3_100, 120);
  assert.equal(tracker.statuses.at(-1), "~20.0 tok/s");
  tracker.emit("agent_settled", {});
  assert.equal(tracker.statuses.at(-1), undefined);
  tracker.emit("agent_start", {});
  startStep(tracker, 4_100);
  streamText(tracker, 6_100, 80);
  assert.equal(tracker.statuses.at(-1), "~10.0 tok/s");
  tracker.emit("session_shutdown", {});
  assert.equal(tracker.statuses.at(-1), undefined);
});

test("settlement with no visible output leaves the footer quiet", () => {
  const tracker = setupTracker();
  tracker.emit("agent_start", {});
  tracker.emit("agent_settled", {});
  assert.equal(tracker.statuses.at(-1), undefined);
});
