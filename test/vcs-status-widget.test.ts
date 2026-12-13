import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import {
  createRefreshCoordinator,
  createVcsStatusWidget,
  formatStatusBar,
  createSummarizer,
  getSummary,
  projectName,
  updateWidget,
  type RunVcsCommand,
} from "../extensions/vcs-status-widget.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function context(cwd: string, writes: Array<string[] | undefined> = [], capture?: (widget: Component) => void) {
  const ctx = {
    cwd,
    hasUI: true,
    model: {
      id: "gpt-5.6-luna",
      name: "GPT 5.6 Luna",
      reasoning: true,
      contextWindow: 272_000,
    },
    thinkingLevel: "high",
    getContextUsage() {
      return { tokens: 105_536, contextWindow: 272_000, percent: 38.8 };
    },
    sessionManager: {
      getLeafId: () => "a",
    },
    ui: {
      theme: {
        fg(_color: string, text: string) {
          return text;
        },
      },
      setWidget(_id: string, factory?: (tui: TUI, theme: Theme) => Component) {
        // SAFETY: the status widget uses only the theme and render width, not the TUI instance.
        const widget = factory?.({} as TUI, ctx.ui.theme);
        if (widget) capture?.(widget);
        writes.push(widget && [...widget.render(100)]);
      },
    },
  } as unknown as ExtensionContext;
  return ctx;
}

async function nextMicrotask() {
  await Promise.resolve();
  await Promise.resolve();
}

test("coalesces overlapping refreshes into one trailing run with the latest context", async () => {
  const batches: Array<ReturnType<typeof deferred<void>>> = [];
  const calls: string[] = [];
  const rendered: string[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const coordinator = createRefreshCoordinator(async (ctx, isCurrent) => {
    calls.push(ctx.cwd);
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    const batch = deferred<void>();
    batches.push(batch);
    await batch.promise;
    concurrent -= 1;
    if (isCurrent()) rendered.push(ctx.cwd);
  });

  const firstContext = context("/first");
  coordinator.activate(firstContext);
  const first = coordinator.request(firstContext);
  await nextMicrotask();

  const second = coordinator.request(context("/second"));
  const latest = coordinator.request(context("/latest"));
  assert.deepEqual(calls, ["/first"]);

  batches[0]!.resolve();
  await first;
  await nextMicrotask();
  assert.deepEqual(calls, ["/first", "/latest"]);
  assert.deepEqual(rendered, []);

  batches[1]!.resolve();
  await Promise.all([second, latest]);
  assert.deepEqual(rendered, ["/latest"]);
  assert.equal(maxConcurrent, 1);
});

test("a waiting handler completes with its coalesced trailing batch", async () => {
  const batches: Array<ReturnType<typeof deferred<void>>> = [];
  const coordinator = createRefreshCoordinator(async () => {
    const batch = deferred<void>();
    batches.push(batch);
    await batch.promise;
  });
  const ctx = context("/repo");
  coordinator.activate(ctx);
  const first = coordinator.request(ctx);
  await nextMicrotask();
  const handler = coordinator.request(ctx);
  batches[0]!.resolve();
  await first;
  await nextMicrotask();
  batches[1]!.resolve();
  await handler;
  assert.equal(batches.length, 2);
});

test("stop releases active and queued callers without allowing restart overlap", async () => {
  const batches: Array<ReturnType<typeof deferred<void>>> = [];
  const restartedBatchStarted = deferred<void>();
  let concurrent = 0;
  let maxConcurrent = 0;
  const coordinator = createRefreshCoordinator(async () => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    const batch = deferred<void>();
    batches.push(batch);
    if (batches.length === 2) restartedBatchStarted.resolve();
    await batch.promise;
    concurrent -= 1;
  });
  const oldContext = context("/old");
  coordinator.activate(oldContext);
  const active = coordinator.request(oldContext);
  await nextMicrotask();
  const queued = coordinator.request(oldContext);

  coordinator.stop();
  await Promise.all([active, queued]);
  coordinator.activate(context("/new"));
  const restarted = coordinator.request(context("/new"));
  await nextMicrotask();
  assert.equal(batches.length, 1);

  batches[0]!.resolve();
  await restartedBatchStarted.promise;
  assert.equal(batches.length, 2);
  assert.equal(maxConcurrent, 1);
  batches[1]!.resolve();
  await restarted;
});

test("stop and restart invalidate old work and suppress post-shutdown writes", async () => {
  const writes: Array<string[] | undefined> = [];
  const oldSummary = deferred<string | undefined>();
  const newSummary = deferred<string | undefined>();
  const oldContext = context("/old", writes);
  const coordinator = createRefreshCoordinator((ctx, isCurrent) =>
    updateWidget(ctx, isCurrent, () =>
      ctx.cwd === "/old" ? oldSummary.promise : newSummary.promise,
    ),
  );
  coordinator.activate(oldContext);
  const oldRequest = coordinator.request(oldContext);
  await nextMicrotask();
  coordinator.stop();

  const newContext = context("/new", writes);
  coordinator.activate(newContext);
  const newRequest = coordinator.request(newContext);
  oldSummary.resolve("stale");
  await oldRequest;
  await nextMicrotask();
  assert.deepEqual(writes, []);

  newSummary.resolve("current");
  await newRequest;
  assert.equal(writes.length, 1);
  assert.match(writes[0]![0]!, /^ GPT 5.6 Luna › think:high ›  new › current +━━━───── 39%$/);
});

test("updateWidget skips work without UI and suppresses stale success and failure", async () => {
  let calls = 0;
  const noUi = { ...context("/headless"), hasUI: false } as ExtensionContext;
  await updateWidget(noUi, () => true, async () => {
    calls += 1;
    return "unused";
  });
  assert.equal(calls, 0);

  const writes: Array<string[] | undefined> = [];
  await updateWidget(context("/stale", writes), () => false, async () => "summary");
  await updateWidget(context("/stale", writes), () => false, async () => {
    throw new Error("failed");
  });
  assert.deepEqual(writes, []);
});

test("formats model, reasoning, project, and VCS into the prompt status bar", () => {
  const line = formatStatusBar(context("/Users/max/pi-config"), " main · 7 files", 80, 38.8);
  assert.match(line, /^GPT 5.6 Luna › think:high ›  pi-config ›  main · 7 files +━━━───── 39%$/);
  assert.equal(visibleWidth(line), 80);
  assert.equal(projectName("/Users/max", "/Users/max"), "~");
});

test("colors the prompt status bar by semantic segment", () => {
  const taggedTheme = {
    fg(color: string, text: string) {
      return `<${color}>${text}</${color}>`;
    },
  } as unknown as Theme;
  const line = formatStatusBar(
    context("/Users/max/pi-config"),
    " main · 7 files",
    800, 70, taggedTheme,
  );
  assert.match(line, /<customMessageLabel>GPT 5\.6 Luna<\/customMessageLabel>/);
  assert.match(
    line,
    /<error>t<\/error><warning>h<\/warning><success>i<\/success><mdLinkUrl>n<\/mdLinkUrl><accent>k<\/accent>/,
  );
  assert.match(line, /<mdLink><\/mdLink> <success>pi-config<\/success>/);
  assert.match(line, /<warning><\/warning> <success>main<\/success>/);
  assert.match(line, /<dim>7 files<\/dim>/);
  assert.match(line, /<dim>.*70%<\/dim>$/);
  for (const [percent, color] of [[71, "warning"], [90, "warning"], [91, "error"]] as const) {
    const status = formatStatusBar(context("/repo"), undefined, 800, percent, taggedTheme);
    assert.ok(status.endsWith(`${percent}%</${color}>`));
  }
});

test("a live widget fits split panes, tracks compaction and caches usage between entries", async () => {
  let widget: Component | undefined;
  const ctx = context("/pi-config", [], w => { widget = w; });
  let leaf = "a";
  let calls = 0;
  Object.assign(ctx.model!, { name: "GPT 6.3 Astra via CLIProxyAPI" });
  Object.assign(ctx.sessionManager, { getLeafId: () => leaf });
  Object.assign(ctx, { getContextUsage: () => { calls++; return { percent: leaf === "a" ? 25 : null }; } });
  await updateWidget(ctx, () => true, async () => " main · 3 files");
  assert.ok(widget);
  assert.match(widget.render(100)[0]!, /^ GPT 6.3 Astra › think:high .*━━────── 25%$/);
  assert.match(widget.render(48)[0]!, /^ Astra › high › pi-config › main +◔ 25%$/);
  for (let width = 1; width <= 120; width++) {
    const line: string | undefined = widget.render(width)[0];
    assert.ok(line !== undefined && visibleWidth(line) <= width);
  }
  assert.equal(calls, 1);
  leaf = "compaction";
  assert.match(widget.render(48)[0]!, /—$/);
  assert.equal(calls, 2);
});

test("context updates do not change which labels fit", () => {
  const ctx = context("/pi-config");
  for (const width of [48, 65, 72, 80]) {
    const labels = [null, 9, 10, 99, 100].map(percent =>
      formatStatusBar(ctx, " main · 12 files", width, percent).split(/ {2,}/)[0]);
    assert.equal(new Set(labels).size, 1);
  }
});

test("VCS failure leaves the prompt and context available", async () => {
  const writes: Array<string[] | undefined> = [];
  await updateWidget(context("/repo", writes), () => true, async () => { throw new Error("offline"); });
  assert.match(writes[0]![0]!, /repo +━━━───── 39%$/);
});

test("getSummary preserves jj and git display behavior", async () => {
  const jjRun: RunVcsCommand = async (command, args) => {
    assert.equal(command, "jj");
    if (args[0] === "root") return "/repo";
    assert.deepEqual(args.slice(0, 4), ["log", "-r", "@", "--no-graph"]);
    return "abc123\ndescription\n2";
  };
  assert.equal(await getSummary("/repo", jjRun), "󱗆 abc123 · description · 2 files");

  const gitRun: RunVcsCommand = async (command, args) => {
    if (command === "jj") throw new Error("not jj");
    if (args[0] === "rev-parse") return "/repo";
    assert.deepEqual(args, ["--no-optional-locks", "status", "--porcelain=v2", "--branch"]);
    return "# branch.oid deadbeefcafe\n# branch.head main\n1 .M N... 100644 100644 100644 a b file.ts";
  };
  assert.equal(await getSummary("/repo", gitRun), " main · 1 file");

  const detachedRun: RunVcsCommand = async (command, args) => {
    if (command === "jj") throw new Error("not jj");
    if (args[0] === "rev-parse") return "/repo";
    return "# branch.oid deadbeefcafe\n# branch.head (detached)\n? new.ts\n? other.ts";
  };
  assert.equal(await getSummary("/repo", detachedRun), " detached deadbee · 2 files");
});

test("createSummarizer detects the repository once and re-probes directories without one", async () => {
  const calls: string[] = [];
  let repo = false;
  const summarize = createSummarizer(async (command, args) => {
    calls.push(`${command} ${args[0]}`);
    if (command === "jj") throw new Error("not jj");
    if (!repo) throw new Error("not a repository");
    if (args[0] === "rev-parse") return "/repo";
    return "# branch.oid abc\n# branch.head main";
  });

  assert.equal(await summarize("/repo"), undefined);
  repo = true;
  assert.equal(await summarize("/repo"), " main · 0 files");
  calls.length = 0;
  assert.equal(await summarize("/repo"), " main · 0 files");
  assert.deepEqual(calls, ["git --no-optional-locks"]);
});

test("shutdown during startup prevents late writes", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  const summary = deferred<string | undefined>();
  createVcsStatusWidget({ summarize: () => summary.promise })(pi);

  const writes: Array<string[] | undefined> = [];
  const ctx = context("/repo", writes);
  const startup = handlers.get("session_start")!({}, ctx);
  await nextMicrotask();
  await handlers.get("session_shutdown")!({}, ctx);
  summary.resolve("late");
  await startup;

  assert.deepEqual(writes, [undefined]);
});

test("input preserves continue semantics", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  createVcsStatusWidget({ summarize: async () => "clean" })(pi);
  const ctx = context("/repo");
  await handlers.get("session_start")!({}, ctx);
  assert.deepEqual(await handlers.get("input")!({}, ctx), { action: "continue" });
  await handlers.get("session_shutdown")!({}, ctx);
});

for (const event of ["model_select", "thinking_level_select"]) {
  test(`${event} re-renders the status bar from the last summary without running VCS commands`, async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const pi = {
      on(name: string, handler: (...args: any[]) => any) {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI;
    let summaries = 0;
    createVcsStatusWidget({
      summarize: async () => {
        summaries += 1;
        return "clean";
      },
    })(pi);
    const writes: Array<string[] | undefined> = [];
    const ctx = context("/repo", writes);
    await handlers.get("session_start")!({}, ctx);

    const switched = {
      ...ctx,
      model: { ...ctx.model!, name: "Claude Opus 5.5" },
      thinkingLevel: "low",
    } as ExtensionContext;
    await handlers.get(event)?.({}, switched);
    await nextMicrotask();
    await nextMicrotask();

    assert.deepEqual(writes.at(-1), [" " + formatStatusBar(switched, "clean", 98, 38.8)]);
    assert.match(writes.at(-1)![0]!, /^ Claude Opus 5\.5 › think:low › /);
    assert.equal(summaries, 1);
    await handlers.get("session_shutdown")!({}, ctx);
  });
}
