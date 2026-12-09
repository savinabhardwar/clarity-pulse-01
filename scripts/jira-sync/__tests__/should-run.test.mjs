import { test } from "node:test";
import assert from "node:assert/strict";
import { lastTargetMark, shouldRun } from "../should-run.mjs";

test("mark is today's 16:30 UTC once it has passed", () => {
  assert.equal(
    lastTargetMark(new Date("2026-12-02T18:00:00Z")).toISOString(),
    "2026-12-02T16:30:00.000Z",
  );
});

test("mark is today's 00:30 UTC (06:00 IST) between 00:30 and 16:30", () => {
  assert.equal(
    lastTargetMark(new Date("2026-12-02T07:00:00Z")).toISOString(),
    "2026-12-02T00:30:00.000Z",
  );
});

test("mark is yesterday's 16:30 UTC before today's 00:30 has passed", () => {
  assert.equal(
    lastTargetMark(new Date("2026-12-02T00:10:00Z")).toISOString(),
    "2026-12-01T16:30:00.000Z",
  );
});

test("runs when no sync has succeeded since the last mark", () => {
  // The 1 Dec 2026 case: last success 04:56 UTC, next firing lands 07:34 UTC on 2 Dec.
  assert.equal(shouldRun("2026-12-01T04:56:17Z", new Date("2026-12-02T07:34:00Z")), true);
});

test("skips when a sync already succeeded since the last mark", () => {
  assert.equal(shouldRun("2026-12-02T01:10:00Z", new Date("2026-12-02T07:34:00Z")), false);
});

test("runs when there has never been a successful sync", () => {
  assert.equal(shouldRun(null, new Date("2026-12-02T07:34:00Z")), true);
});
