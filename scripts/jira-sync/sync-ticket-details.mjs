// Refreshes `ticket_details` (migration 0084) for tickets in a tracked sprint:
// PRs, parent, linked tickets, estimate changes, time in status and the latest
// comments, for
// team-pulse-54's People page. Queries Jira directly and writes only its own
// table, so run-full-sync.mjs runs it non-fatally. Must run after the main
// sync, which creates the `tickets` rows these hang off.
import pg from "pg";
import { pathToFileURL } from "node:url";
import { recentComments } from "./lib/comment-text.mjs";
import { upsert } from "./lib/db.mjs";
import { withRetry, isRetryableHttpStatus, isRetryablePgError } from "./lib/retry.mjs";

// Jira's built-in "Development" field (fed by the GitHub integration).
const DEVELOPMENT_FIELD = process.env.JIRA_DEVELOPMENT_FIELD || "customfield_10000";
const SEARCH_CHUNK = 100;
const CHANGELOG_CHUNK = 1000;

const PR_URL =
  /https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[\w.\-/]+?\/(?:pull|merge_requests|pull-requests)\/\d+/gi;

/** Pure: distinct PR links anywhere in an issue's comments, in the order posted. */
export function extractPrUrls(comments) {
  return [...new Set(JSON.stringify(comments ?? []).match(PR_URL) ?? [])];
}

/**
 * Pure: PR count and overall state from the Development field, which arrives as
 * `{pullrequest={...}, json={"cachedValue":{...}}}` -- a Java map printed as
 * text with the real JSON inside.
 */
export function parseDevelopment(value) {
  const none = { count: 0, state: null };
  if (typeof value !== "string") return none;
  const start = value.indexOf("json={");
  const end = value.lastIndexOf("}");
  if (start === -1 || end <= start) return none;
  try {
    const parsed = JSON.parse(value.slice(start + "json=".length, end));
    const overall = parsed.cachedValue?.summary?.pullrequest?.overall;
    return overall?.count ? { count: overall.count, state: overall.state ?? null } : none;
  } catch {
    return none;
  }
}

/** Pure: Jira issue links -> what the drawer shows, worded from this ticket's side. */
export function extractLinks(issuelinks) {
  return (issuelinks ?? []).flatMap((l) => {
    const other = l.outwardIssue ?? l.inwardIssue;
    if (!other) return [];
    return [
      {
        key: other.key,
        summary: other.fields?.summary ?? "",
        status: other.fields?.status?.name ?? null,
        relation: l.outwardIssue ? l.type?.outward : l.type?.inward,
      },
    ];
  });
}

const REVIEW_STATUSES = new Set(["Testing", "Review"]);
const WORK_STATUSES = new Set(["To Do", "In Progress", "Rework"]);

/**
 * Pure: changelog -> estimate changes, when the current status began, and how
 * often the ticket went from Testing/Review back to work. Setting an estimate
 * for the first time isn't a change; clearing one is (`to: null`).
 */
export function summariseChangelog(histories, createdIso) {
  const ordered = [...(histories ?? [])].sort((a, b) => a.created - b.created);
  const estimateChanges = [];
  let statusSince = createdIso;
  let sentBack = 0;
  for (const h of ordered) {
    const at = new Date(h.created).toISOString();
    for (const item of h.items) {
      if (item.fieldId === "status") {
        statusSince = at;
        if (REVIEW_STATUSES.has(item.fromString) && WORK_STATUSES.has(item["toString"])) sentBack++;
      } else if (item.fieldId === "timeoriginalestimate") {
        const from = Number(item.from) || 0;
        const to = Number(item.to) || null;
        if (from > 0 && from !== to) {
          estimateChanges.push({ from, to, at, by: h.author?.displayName ?? null });
        }
      }
    }
  }
  return { estimateChanges, statusSince, sentBack };
}

function headers() {
  const { JIRA_EMAIL: email, JIRA_API_TOKEN: token } = process.env;
  if (!email || !token) throw new Error("JIRA_EMAIL / JIRA_API_TOKEN not set");
  return {
    Authorization: "Basic " + Buffer.from(`${email}:${token}`).toString("base64"),
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

function request(jiraBaseUrl, path, body) {
  return withRetry(
    async () => {
      const res = await fetch(`${jiraBaseUrl}${path}`, {
        method: body ? "POST" : "GET",
        headers: headers(),
        body: body && JSON.stringify(body),
      });
      if (!res.ok) {
        const err = new Error(`Jira ${path} failed: ${res.status} ${await res.text()}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    {
      label: `ticket-details ${path}`,
      isRetryable: (err) => isRetryableHttpStatus(err?.status ?? 0),
    },
  );
}

const chunks = (list, size) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size),
  );

async function fetchIssues(jiraBaseUrl, keys) {
  const issues = [];
  for (const chunk of chunks(keys, SEARCH_CHUNK)) {
    let nextPageToken;
    do {
      const body = await request(jiraBaseUrl, "/rest/api/3/search/jql", {
        jql: `key in (${chunk.join(",")})`,
        fields: ["created", "parent", "issuelinks", "comment", DEVELOPMENT_FIELD],
        maxResults: SEARCH_CHUNK,
        nextPageToken,
      });
      issues.push(...(body.issues ?? []));
      nextPageToken = body.nextPageToken;
    } while (nextPageToken);
  }
  // Search embeds only the first page of a long thread; the latest comments are
  // what the drawer shows, so fetch those for the few tickets it cuts short.
  for (const issue of issues) {
    const thread = issue.fields.comment;
    if (!thread || thread.total <= (thread.comments?.length ?? 0)) continue;
    const newest = await request(
      jiraBaseUrl,
      `/rest/api/3/issue/${issue.key}/comment?orderBy=-created&maxResults=100`,
    );
    const seen = new Set(thread.comments.map((c) => c.id));
    thread.comments.push(...newest.comments.filter((c) => !seen.has(c.id)));
  }
  return issues;
}

async function fetchChangelogs(jiraBaseUrl, keys) {
  const byIssueId = new Map();
  for (const chunk of chunks(keys, CHANGELOG_CHUNK)) {
    let nextPageToken;
    do {
      const body = await request(jiraBaseUrl, "/rest/api/3/changelog/bulkfetch", {
        issueIdsOrKeys: chunk,
        fieldIds: ["status", "timeoriginalestimate"],
        maxResults: 1000,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      for (const log of body.issueChangeLogs ?? []) {
        // One issue's history can be split across pages.
        byIssueId.set(log.issueId, [...(byIssueId.get(log.issueId) ?? []), ...log.changeHistories]);
      }
      nextPageToken = body.nextPageToken;
    } while (nextPageToken);
  }
  return byIssueId;
}

export async function syncTicketDetails(databaseUrl, jiraBaseUrl = process.env.JIRA_BASE_URL) {
  if (!jiraBaseUrl) throw new Error("JIRA_BASE_URL not set");
  const base = jiraBaseUrl.replace(/\/$/, "");
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false },
  });
  try {
    const { rows: tickets } = await withRetry(
      () =>
        pool.query(
          `select tk.id, tk.jira_key from tickets tk
           join v_tracked_sprints s on s.id = tk.sprint_id and s.is_tracked`,
        ),
      { label: "ticket-details lookup", isRetryable: isRetryablePgError },
    );
    const idByKey = new Map(tickets.map((t) => [t.jira_key, t.id]));
    const keys = [...idByKey.keys()];
    const [issues, changelogs] = await Promise.all([
      fetchIssues(base, keys),
      fetchChangelogs(base, keys),
    ]);

    const rows = issues
      // A ticket moved to another project comes back under its new key.
      .filter((i) => idByKey.has(i.key))
      .map((i) => {
        const f = i.fields;
        const dev = parseDevelopment(f[DEVELOPMENT_FIELD]);
        const log = summariseChangelog(changelogs.get(i.id), f.created);
        return {
          ticket_id: idByKey.get(i.key),
          parent: f.parent
            ? JSON.stringify({
                key: f.parent.key,
                summary: f.parent.fields?.summary ?? "",
                type: f.parent.fields?.issuetype?.name ?? null,
              })
            : null,
          links: JSON.stringify(extractLinks(f.issuelinks)),
          pr_urls: extractPrUrls(f.comment?.comments),
          pr_count: dev.count,
          pr_state: dev.state,
          estimate_changes: JSON.stringify(log.estimateChanges),
          status_since: log.statusSince,
          sent_back_count: log.sentBack,
          recent_comments: JSON.stringify(recentComments(f.comment?.comments)),
          synced_at: new Date(),
        };
      });
    await upsert(pool, "ticket_details", rows, { conflictColumns: ["ticket_id"] });
    return {
      tickets: rows.length,
      withPr: rows.filter((r) => r.pr_urls.length > 0 || r.pr_count > 0).length,
      withLinks: rows.filter((r) => r.links !== "[]").length,
      estimateChanged: rows.filter((r) => r.estimate_changes !== "[]").length,
      commentsWithheld: rows
        .flatMap((r) => JSON.parse(r.recent_comments))
        .filter((c) => c.text === null).length,
      sentBack: rows.filter((r) => r.sent_back_count > 0).length,
    };
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  console.log("[sync-ticket-details] done:", await syncTicketDetails(databaseUrl));
}
