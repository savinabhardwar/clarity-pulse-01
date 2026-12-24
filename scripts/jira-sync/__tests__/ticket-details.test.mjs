import test from "node:test";
import assert from "node:assert/strict";
import {
  extractLinks,
  extractPrUrls,
  parseDevelopment,
  summariseChangelog,
} from "../sync-ticket-details.mjs";

test("extractPrUrls finds distinct PR links in rich-text comments only", () => {
  const url = "https://github.com/acme/web-app/pull/12";
  const comments = [
    { body: { content: [{ type: "inlineCard", attrs: { url: `${url}/files` } }] } },
    {
      body: { content: [{ type: "text", text: `see ${url} and https://github.com/acme/web-app` }] },
    },
    { body: { content: [{ type: "text", text: "javascript:alert(1)/pull/3" }] } },
  ];
  assert.deepEqual(extractPrUrls(comments), [url]);
  assert.deepEqual(extractPrUrls(undefined), []);
});

test("parseDevelopment reads the JSON inside Jira's text wrapper", () => {
  const json = (count) =>
    `{pullrequest={dataType=pullrequest, state=MERGED}, json={"cachedValue":{"errors":[],"summary":{"pullrequest":{"overall":{"count":${count},"state":"MERGED"}}}},"isStale":true}}`;
  assert.deepEqual(parseDevelopment(json(2)), { count: 2, state: "MERGED" });
  assert.deepEqual(parseDevelopment(json(0)), { count: 0, state: null });
  assert.deepEqual(parseDevelopment("{}"), { count: 0, state: null });
  assert.deepEqual(parseDevelopment("{json={broken}"), { count: 0, state: null });
  assert.deepEqual(parseDevelopment(null), { count: 0, state: null });
});

test("extractLinks words the relation from this ticket's side", () => {
  const type = { inward: "is blocked by", outward: "blocks" };
  const issue = (key) => ({ key, fields: { summary: key, status: { name: "Done" } } });
  assert.deepEqual(
    extractLinks([
      { type, outwardIssue: issue("A-1") },
      { type, inwardIssue: issue("A-2") },
    ]).map((l) => `${l.relation} ${l.key}`),
    ["blocks A-1", "is blocked by A-2"],
  );
});

test("summariseChangelog: first estimate is not a change, order doesn't matter", () => {
  const est = (created, from, to) => ({
    created,
    author: { displayName: "Dev" },
    items: [{ fieldId: "timeoriginalestimate", from, to }],
  });
  const status = (created, fromString, to) => ({
    created,
    items: [{ fieldId: "status", fromString, toString: to }],
  });
  const r = summariseChangelog(
    [
      status(5000, "Testing", "Rework"),
      est(3000, "14400", "28800"),
      est(1000, null, "14400"),
      est(4000, "28800", null),
      status(2000, "In Progress", "Testing"),
    ],
    "2026-12-01T00:00:00.000Z",
  );
  assert.deepEqual(
    r.estimateChanges.map((c) => [c.from, c.to]),
    [
      [14400, 28800],
      [28800, null],
    ],
  );
  assert.equal(r.sentBack, 1);
  assert.equal(r.statusSince, new Date(5000).toISOString());
  assert.equal(
    summariseChangelog([], "2026-12-01T00:00:00.000Z").statusSince,
    "2026-12-01T00:00:00.000Z",
  );
});
