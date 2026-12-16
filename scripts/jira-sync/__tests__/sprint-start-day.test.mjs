import { test } from "node:test";
import assert from "node:assert/strict";
import { istDayStart } from "../lib/workdays.mjs";
import { computeMetrics } from "../lib/metrics.mjs";

test("istDayStart returns midnight IST on the sprint's first day", () => {
  assert.equal(istDayStart("2026-12-14T15:46:07Z").toISOString(), "2026-12-13T18:30:00.000Z");
  assert.equal(istDayStart("2026-08-30T23:00:00Z").toISOString(), "2026-08-30T18:30:00.000Z");
});

test("first-day hours count when the sprint was started late, without raising the target", () => {
  const log = (started, hours) => ({
    authorAccountId: "a",
    started,
    created: started,
    seconds: hours * 3600,
  });
  const { personMetrics } = computeMetrics({
    asOf: new Date("2026-12-16T07:00:00Z"),
    trackedSprints: [
      {
        jiraProjectKey: "TT",
        name: "TT Sprint",
        startDate: "2026-12-14T15:46:07Z",
        endDate: "2026-12-25T18:30:00Z",
      },
    ],
    issues: [
      {
        key: "TT-1",
        project: "TT",
        summary: "x",
        status: "In Progress",
        statusCategory: "indeterminate",
        updated: "2026-12-15T09:00:00Z",
        created: "2026-12-10T09:00:00Z",
        assignee: { accountId: "a", name: "A" },
        estimateSeconds: 36000,
        remainingSeconds: 0,
        spentSeconds: 64800,
        comments: [],
        worklogs: [
          log("2026-12-11T09:00:00Z", 3), // previous sprint -- still excluded
          log("2026-12-14T05:00:00Z", 7), // Monday, before "Start sprint" was clicked
          log("2026-12-15T05:00:00Z", 8),
        ],
      },
    ],
    epicToProjectId: new Map(),
    teamSeed: [{ accountId: "a", name: "A", team: "T" }],
  });
  assert.equal(personMetrics[0].hoursLogged, 15);
  assert.equal(personMetrics[0].paceTargetHours, 14);
});
