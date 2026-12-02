import { test } from "node:test";
import assert from "node:assert/strict";
import { pickActiveSprint, STALE_AFTER_DAYS } from "../lib/active-sprint.mjs";

const NOW = new Date("2026-12-02T08:00:00Z");
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

test("returns the active sprint, ignoring closed ones", () => {
  const sprints = [
    { name: "KH Sprint 7", state: "closed", endDate: daysAgo(12) },
    { name: "KH Sprint 8", state: "active", endDate: "2026-12-11T00:00:00Z" },
  ];
  assert.equal(pickActiveSprint(sprints, NOW).name, "KH Sprint 8");
});

test("returns null when nothing is active", () => {
  assert.equal(pickActiveSprint([{ name: "X", state: "closed" }], NOW), null);
  assert.equal(pickActiveSprint([], NOW), null);
  assert.equal(pickActiveSprint(undefined, NOW), null);
});

test("keeps a sprint that is overdue by days, as at a late rollover", () => {
  const sprint = { name: "AV Sprint 7", state: "active", endDate: daysAgo(10) };
  assert.equal(pickActiveSprint([sprint], NOW), sprint);
});

test("keeps a sprint exactly at the threshold", () => {
  const sprint = { name: "Y", state: "active", endDate: daysAgo(STALE_AFTER_DAYS) };
  assert.equal(pickActiveSprint([sprint], NOW), sprint);
});

test("drops an abandoned sprint whose end date is weeks behind", () => {
  const sprint = { name: "TEAMSANK Sprint 11", state: "active", endDate: "2026-08-28T10:25:00Z" };
  assert.equal(pickActiveSprint([sprint], NOW), null);
});

test("keeps an active sprint with no or unparseable end date", () => {
  const noEnd = { name: "Z", state: "active" };
  const bad = { name: "W", state: "active", endDate: "not a date" };
  assert.equal(pickActiveSprint([noEnd], NOW), noEnd);
  assert.equal(pickActiveSprint([bad], NOW), bad);
});
