import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyOverrides,
  loadOverrides,
  mergeOverrides,
  parseOverrides,
  saveOverrides,
  serializeOverrides,
} from "./overrides.ts";
import type { SkillInvocationMode, SkillRecord } from "./types.ts";

describe("parseOverrides", () => {
  it("round-trips through serializeOverrides in name order", () => {
    const overrides = new Map<string, SkillInvocationMode>([
      ["zeta", "manual-only"],
      ["alpha", "agent-invocable"],
    ]);
    const raw = serializeOverrides(overrides);
    assert.equal(raw, '{\n  "skills": {\n    "alpha": "agent-invocable",\n    "zeta": "manual-only"\n  }\n}\n');
    assert.deepEqual(parseOverrides(raw), overrides);
  });

  it("rejects unknown modes and malformed files", () => {
    assert.throws(() => parseOverrides('{"skills":{"a":"off"}}'), /invalid mode/);
    assert.throws(() => parseOverrides('{"a":"manual-only"}'), /"skills" object/);
    assert.throws(() => parseOverrides("not json"));
  });
});

describe("applyOverrides", () => {
  it("changes only overridden skills", () => {
    const skills = [
      { name: "hidden", disableModelInvocation: false },
      { name: "shown", disableModelInvocation: true },
      { name: "untouched", disableModelInvocation: true },
    ];
    applyOverrides(
      skills,
      new Map([
        ["hidden", "manual-only"],
        ["shown", "agent-invocable"],
      ]),
    );
    assert.deepEqual(
      skills.map((skill) => skill.disableModelInvocation),
      [true, false, true],
    );
  });
});

describe("mergeOverrides", () => {
  it("stores changes that differ from frontmatter, drops changes back to it, and keeps the rest", () => {
    const existing = new Map<string, SkillInvocationMode>([
      ["reverted", "manual-only"],
      ["other-project", "manual-only"],
      ["toggled-elsewhere", "manual-only"],
    ]);
    const shown = [
      record("newly-manual", "agent-invocable", "agent-invocable"),
      record("reverted", "agent-invocable", "manual-only"),
      record("toggled-elsewhere", "agent-invocable", "agent-invocable"),
    ];
    const desired = new Map<string, SkillInvocationMode>([
      ["newly-manual", "manual-only"],
      ["reverted", "agent-invocable"],
      ["toggled-elsewhere", "agent-invocable"],
    ]);

    assert.deepEqual(
      mergeOverrides(existing, shown, desired),
      new Map([
        ["other-project", "manual-only"],
        ["toggled-elsewhere", "manual-only"],
        ["newly-manual", "manual-only"],
      ]),
    );
  });
});

describe("loadOverrides and saveOverrides", () => {
  it("treats a missing file as empty and persists saved overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-skill-toggle-"));
    try {
      const path = join(dir, "nested", "skill-toggle.json");
      assert.deepEqual(await loadOverrides(path), new Map());

      await saveOverrides(path, new Map([["council", "manual-only"]]));
      assert.deepEqual(await loadOverrides(path), new Map([["council", "manual-only"]]));
      assert.match(await readFile(path, "utf8"), /"council": "manual-only"/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the file when its contents are invalid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-skill-toggle-"));
    try {
      const path = join(dir, "skill-toggle.json");
      await writeFile(path, "[]", "utf8");
      await assert.rejects(loadOverrides(path), (error: Error) => error.message.startsWith(path));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function record(name: string, defaultMode: SkillInvocationMode, mode: SkillInvocationMode): SkillRecord {
  return { name, description: "", filePath: `/skills/${name}/SKILL.md`, source: "user local", defaultMode, mode };
}
