import test from "node:test";
import assert from "node:assert/strict";
import { commentText, isSensitive, recentComments } from "../lib/comment-text.mjs";

const p = (...content) => ({ type: "paragraph", content });
const text = (t) => ({ type: "text", text: t });
const doc = (...content) => ({ type: "doc", content });

test("commentText flattens rich text", () => {
  const body = doc(
    p(
      { type: "mention", attrs: { text: "@Kiran" } },
      text(" please check"),
      { type: "hardBreak" },
      text("today"),
    ),
    {
      type: "bulletList",
      content: [
        { type: "listItem", content: [p(text("one"))] },
        { type: "listItem", content: [p(text("two"))] },
      ],
    },
    p({ type: "inlineCard", attrs: { url: "https://github.com/a/b/pull/1" } }),
    { type: "mediaSingle", content: [{ type: "media", attrs: {} }] },
  );
  assert.equal(
    commentText(body),
    "@Kiran please check\ntoday\n- one\n- two\nhttps://github.com/a/b/pull/1\n[attachment]",
  );
  assert.equal(commentText(null), "");
});

test("isSensitive catches credentials, addresses and contacts", () => {
  for (const s of [
    "password: hunter22x",
    "The API key = 9f8e7d6c5b",
    'secret "abc12345"',
    "enable secret 9 $9$abcdefgh$ijkl",
    "root:$6$saltsalt$hashhash",
    "postgres://app:pw@db.internal/x",
    "ghp_abcdefghijklmnopqrstuvwxyz0123",
    "-----BEGIN RSA PRIVATE KEY-----",
    "host is 10.20.30.4",
    "AS6 on Gi3/26, allowed VLANs 104,1337",
    "mail jo.bloggs@example.com",
    "call +44 7700 900123",
    "ring 0161 496 0000",
  ])
    assert.equal(isSensitive(s), true, s);
});

test("isSensitive leaves ordinary comments alone", () => {
  for (const s of [
    "Tested login with a wrong password, works as expected.",
    "The token is refreshed once and the call retried.",
    "Authorization: Bearer <token>",
    "Released in v1.24.3 on 2026-12-22, see CX-485",
    "Merged https://github.com/acme/web/pull/342",
    "Pass rate 80%, 1,234,567 rows checked",
  ])
    assert.equal(isSensitive(s), false, s);
});

test("recentComments: latest three, no bot, long text cut, sensitive text withheld", () => {
  const c = (displayName, day, t) => ({
    author: { displayName },
    created: `2026-12-${day}T10:00:00.000+0530`,
    body: doc(p(text(t))),
  });
  const r = recentComments([
    c("A", 10, "oldest"),
    c("B", 12, "x".repeat(600)),
    c("C", 11, `${"y".repeat(600)} 10.0.0.1`),
    c("Automation for Jira", 20, "noise"),
    c("D", 13, "newest"),
  ]);
  assert.deepEqual(
    r.map((x) => x.by),
    ["D", "B", "C"],
  );
  assert.equal(r[0].text, "newest");
  assert.equal(r[1].text.length, 501);
  assert.equal(r[2].text, null);
});
