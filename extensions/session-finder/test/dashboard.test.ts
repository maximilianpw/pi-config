import assert from "node:assert/strict";
import test from "node:test";
import { liveSessions, matchPane } from "../dashboard.ts";

test("live sessions require a Pi hook identity, never just a matching directory", () => {
  const row = { sessionId: "s1", sessionPath: "/tmp/s.jsonl", cwd: "/tmp", sessionTitle: "Title", modified: 0 };
  const live = (kind: string, value: string) => liveSessions(JSON.stringify({ result: { agents: [
    { agent: "pi", agent_session: { source: "herdr:pi", kind, value }, agent_status: "working", pane_id: "w3:p1" },
    { agent: "pi", cwd: "/tmp", pane_id: "w3:p2" },
  ] } }));
  assert.equal(matchPane(live("path", row.sessionPath), row)?.state, "working");
  assert.equal(matchPane(live("id", row.sessionId), row)?.pane, "w3:p1");
  assert.equal(matchPane(live("path", "/tmp/other.jsonl"), row), undefined);
});
