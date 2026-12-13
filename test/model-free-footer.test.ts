import assert from "node:assert/strict";
import test from "node:test";
import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { computeSessionUsage } from "../extensions/shared/session-usage.ts";
import { installModelFreeFooter } from "../extensions/model-free-footer.ts";

type FooterFactory = Exclude<Parameters<ExtensionContext["ui"]["setFooter"]>[0], undefined>;

const plainTheme = {
  fg(_color: string, text: string) {
    return text;
  },
} as unknown as Theme;

function context() {
  return {
    cwd: "/Users/max/pi-config",
    mode: "tui",
    model: { id: "gpt-5.6-luna", contextWindow: 272_000 },
    getContextUsage() {
      return { tokens: 8_300, contextWindow: 272_000, percent: 3.1 };
    },
    sessionManager: {
      getSessionId() {
        return "session";
      },
      getLeafId() {
        return null;
      },
      getSessionName() {
        return undefined;
      },
      getEntries() {
        return [];
      },
    },
    ui: {},
  } as unknown as ExtensionContext;
}

const statuses = new Map([["quota", "quota 58% · 2/2 ready MCP 0/1"]]);
const footerData = {
  getGitBranch() {
    return "main";
  },
  getExtensionStatuses() {
    return new Map(statuses);
  },
  getAvailableProviderCount() {
    return 2;
  },
  onBranchChange() {
    return () => {};
  },
} satisfies ReadonlyFooterDataProvider;

test("footer is quiet when idle and puts live throughput on the right", () => {
  let factory: FooterFactory | undefined;
  installModelFreeFooter(context(), (next) => {
    factory = next;
  });

  assert.ok(factory);
  const component = factory(
    { requestRender() {} } as never,
    plainTheme,
    footerData,
  );
  assert.deepEqual(component.render(100), ["quota 58% · 2/2 ready MCP 0/1"]);
  statuses.set("tps", "~42.0 tok/s");
  const [line] = component.render(100);
  statuses.delete("tps");
  assert.equal(line?.length, 100);
  assert.match(line ?? "", /^quota 58% · 2\/2 ready MCP 0\/1 +~42.0 tok\/s$/);
});

const usage = (input: number, cost: number) => ({
  input,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

test("session usage includes usage entries such as cache warming", () => {
  const totals = computeSessionUsage([
    { type: "message", message: { role: "assistant", usage: usage(100, 0.5) } },
    { type: "usage", kind: "cache_warm", usage: usage(40, 0.25) },
  ] as never);
  assert.equal(totals.input, 140);
  assert.equal(totals.output, 2);
  assert.equal(totals.cost, 0.75);
});

test("footer rescans entries only when the leaf moves", () => {
  let leaf = "a";
  let scans = 0;
  const ctx = context();
  Object.assign(ctx.sessionManager, {
    getLeafId: () => leaf,
    getEntries: () => {
      scans += 1;
      return [{ type: "usage", usage: usage(100, 0.25) }];
    },
  });
  let factory: FooterFactory | undefined;
  installModelFreeFooter(ctx, (next) => {
    factory = next;
  });
  const component = factory!({ requestRender() {} } as never, plainTheme, footerData);
  assert.match(component.render(80)[0]!, / +\$0\.250$/);
  component.render(80);
  assert.equal(scans, 1);
  leaf = "b";
  component.render(80);
  assert.equal(scans, 2);
});
