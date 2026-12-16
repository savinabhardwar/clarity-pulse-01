// Production Jira fetcher for the GitHub Actions runner (no MCP access
// there -- MCP tools only exist inside interactive Claude sessions).
// Mirrors the exact JQL/fields used to build the verified local cache,
// but resolves each project's CURRENT sprint dynamically via
// `Sprint in openSprints()` instead of a hardcoded sprint name, so it
// self-corrects when a team's sprint rolls over (this is exactly the
// bug found during development: a hardcoded "Team Sprint 32" silently
// went stale once the board moved on to "Team Sprint 35").

import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withRetry, isRetryableHttpStatus } from "./lib/retry.mjs";
import { pickActiveSprint } from "./lib/active-sprint.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(__dirname, "cache");

const JIRA_BASE = process.env.JIRA_BASE_URL; // e.g. https://alldaypa.atlassian.net
const JIRA_EMAIL = process.env.JIRA_EMAIL;
const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN;
const SPRINT_FIELD = process.env.JIRA_SPRINT_FIELD || "customfield_10020";
const QA_ASSIGNEE_FIELD = process.env.JIRA_QA_ASSIGNEE_FIELD || "customfield_10690";
const QA_PLANNED_HOURS_FIELD = process.env.JIRA_QA_PLANNED_HOURS_FIELD || "customfield_10691";
const CO_ASSIGNEE_FIELD = process.env.JIRA_CO_ASSIGNEE_FIELD || "customfield_10757";
const CO_ASSIGNEE_HOURS_FIELD = process.env.JIRA_CO_ASSIGNEE_HOURS_FIELD || "customfield_10790";

export const JIRA_PROJECTS = [
  { key: "TEAM", name: "Team-PixelBlinders" },
  { key: "TI", name: "Team - Infrastructure" },
  { key: "TEAMSANKYA", name: "Team Sankya" },
  { key: "TT", name: "Team - Telephony" },
  { key: "TRG", name: "Team RUMA GPT" },
  { key: "QIP", name: "QIP" },
  { key: "PBX", name: "PBX Manager" },
  { key: "KA", name: "Keyboardless Agent" },
  { key: "CP", name: "CX Pass" },
  { key: "UM", name: "Usage Monitoring" },
  { key: "AMY", name: "Amy(17E Pro)" },
  { key: "CX", name: "CX Omnichannel" },
  { key: "ACX", name: "ACX" },
  { key: "AA", name: "Agent Assist" },
  { key: "KH", name: "Knowledge Hub" },
  { key: "AV", name: "AVANI" },
  { key: "LT", name: "Line Tester" },
  // Jira's real project name has a trailing space ("Billing "), which
  // silently broke every JQL query using `project = "Billing"` -- it
  // matched nothing, so BL never actually got fetched despite being in
  // this list. Using the key here avoids depending on that stray
  // whitespace ever being fixed (or re-broken) on the Jira side.
  { key: "BL", name: "BL" },
  // Jira has a second, long-stale project also literally named "MI
  // Reporting" (key MI, last activity April) -- JQL `project = "MI
  // Reporting"` matches by exact name and silently resolved to that one
  // instead of this one. Using the key here disambiguates unambiguously.
  { key: "MR", name: "MR" },
  { key: "FR", name: "Forecasting" },
  { key: "TP", name: "Training Platform" },
];

function authHeader() {
  if (!JIRA_EMAIL || !JIRA_API_TOKEN) throw new Error("JIRA_EMAIL / JIRA_API_TOKEN not set");
  return "Basic " + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64");
}

// A single page's request+response, wrapped in retry -- rate limiting
// (429) and transient 5xx responses are common on a large paginated
// fetch across JIRA_PROJECTS' full ticket/worklog/comment history and
// shouldn't fail the entire sync. A genuine 400 (bad JQL) or 401/403
// (bad token/permissions) fails immediately instead of burning retries
// on something that will never succeed.
async function jiraSearchPage({ jql, fields, maxResults, nextPageToken }) {
  return withRetry(
    async () => {
      const res = await fetch(`${JIRA_BASE}/rest/api/3/search/jql`, {
        method: "POST",
        headers: { Authorization: authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ jql, fields, maxResults, nextPageToken }),
      });
      if (!res.ok) {
        const text = await res.text();
        const err = new Error(`Jira search failed: ${res.status} ${text}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    {
      label: `Jira search (jql=${jql.slice(0, 60)}...)`,
      isRetryable: (err) => isRetryableHttpStatus(err.status),
    },
  );
}

async function jiraSearch({ jql, fields, maxResults = 100 }) {
  const results = [];
  let nextPageToken;
  do {
    const body = await jiraSearchPage({ jql, fields, maxResults, nextPageToken });
    results.push(...body.issues);
    nextPageToken = body.nextPageToken;
  } while (nextPageToken);
  return results;
}

function slimIssue(issue) {
  const f = issue.fields;
  return {
    key: issue.key,
    project: f.project.key,
    summary: f.summary,
    issuetype: f.issuetype?.name,
    status: f.status?.name,
    statusCategory: f.status?.statusCategory?.key,
    priority: f.priority?.name ?? null,
    assignee: f.assignee ? { accountId: f.assignee.accountId, name: f.assignee.displayName } : null,
    reporter: f.reporter ? { accountId: f.reporter.accountId, name: f.reporter.displayName } : null,
    created: f.created,
    updated: f.updated,
    resolutiondate: f.resolutiondate ?? null,
    statusCategoryChangedAt: f.statuscategorychangedate ?? null,
    estimateSeconds: f.timeoriginalestimate ?? null,
    remainingSeconds: f.timeestimate ?? null,
    spentSeconds: f.timespent ?? 0,
    qaAssignee: f[QA_ASSIGNEE_FIELD]
      ? { accountId: f[QA_ASSIGNEE_FIELD].accountId, name: f[QA_ASSIGNEE_FIELD].displayName }
      : null,
    // Jira's Number custom field type returns plain hours (e.g. 2), not
    // seconds like the native estimate fields -- converted to seconds at
    // the point of use in sync.mjs so it stores/compares like every other
    // *_seconds column.
    qaPlannedHours:
      typeof f[QA_PLANNED_HOURS_FIELD] === "number" ? f[QA_PLANNED_HOURS_FIELD] : null,
    // Jira Standard has no native multi-assignee support -- "Co-Assignee"
    // (customfield_10757, multi-user picker) fills that gap. Array field:
    // empty/null on issues where it's unset.
    coAssignees: Array.isArray(f[CO_ASSIGNEE_FIELD])
      ? f[CO_ASSIGNEE_FIELD].map((u) => ({ accountId: u.accountId, name: u.displayName }))
      : [],
    // "Co-Assignee Hours" -- plain hours, like QA Planned Hours above.
    coAssigneeHours:
      typeof f[CO_ASSIGNEE_HOURS_FIELD] === "number" ? f[CO_ASSIGNEE_HOURS_FIELD] : null,
    parent: f.parent
      ? {
          key: f.parent.key,
          summary: f.parent.fields?.summary,
          issuetype: f.parent.fields?.issuetype?.name,
        }
      : null,
    labels: f.labels ?? [],
    worklogs: (f.worklog?.worklogs ?? []).map((w) => ({
      id: w.id,
      authorAccountId: w.author.accountId,
      authorName: w.author.displayName,
      started: w.started,
      created: w.created,
      seconds: w.timeSpentSeconds,
    })),
    comments: (f.comment?.comments ?? []).map((c) => ({
      authorAccountId: c.author?.accountId,
      authorName: c.author?.displayName,
      created: c.created,
      body: typeof c.body === "string" ? c.body.slice(0, 200) : "",
    })),
  };
}

async function fetchTrackedSprints() {
  const tracked = [];
  for (const p of JIRA_PROJECTS) {
    const issues = await jiraSearch({
      jql: `project = "${p.name}" AND Sprint in openSprints()`,
      fields: [SPRINT_FIELD],
      maxResults: 1,
    });
    if (issues.length === 0) continue;
    const sprints = issues[0].fields[SPRINT_FIELD] || [];
    // Deliberately NO fallback to sprints[sprints.length - 1] here -- that
    // fallback used to grab whatever sprint happened to be last in this
    // issue's sprint history, CLOSED or not, whenever Jira reported no
    // genuinely 'active' one (e.g. a brand-new board whose first real
    // sprint hasn't been created yet, right as its old shared board's
    // sprint just closed). sync.mjs trusts fetchTrackedSprints' output as
    // truth for is_tracked, and its closed-sprint purge then deletes every
    // ticket sitting in whatever it's handed -- so a stale closed sprint
    // here meant purging a project's tickets with nothing valid to
    // replace them, emptying the tickets table until Jira actually
    // started a new sprint (caught by the smoke test, but only self-heals
    // on the NEXT scheduled run, up to a day later). If no genuinely
    // active sprint exists for a project this run, skip it entirely --
    // sync.mjs's is_tracked flip only touches projects present in this
    // run's list, so the project's previously-tracked sprint (and its
    // tickets) are simply left alone until a real new sprint shows up.
    // pickActiveSprint also returns null for an "active" sprint whose end
    // date is weeks behind (an abandoned board nobody closed) -- see
    // lib/active-sprint.mjs.
    const active = pickActiveSprint(sprints);
    if (!active) continue;
    tracked.push({
      jiraProjectKey: p.key,
      name: active.name,
      startDate: active.startDate,
      endDate: active.endDate,
      state: active.state,
      // Jira returns "" rather than omitting the field when no goal has
      // been set on the sprint -- normalize to null so downstream code
      // (and the DB column) can tell "no goal" apart from an empty string.
      goal: active.goal || null,
    });
  }
  return tracked;
}

async function fetchInWindowIssues(trackedSprints) {
  // issuetype != Epic -- an Epic sitting in a sprint is a container, not
  // a work item someone logs hours against directly; work happens on
  // its CHILD tickets. Without this exclusion an Epic assigned to
  // someone (a common ownership convention) got ingested into `tickets`
  // like any other ticket and then wrongly counted as neglected WIP --
  // dark-WIP penalized the assignee for not logging a worklog/comment
  // against the Epic itself, which nobody ever would. Mirrors
  // fetchHistory's existing exclusion below.
  const clause = trackedSprints
    .map((s) => JIRA_PROJECTS.find((p) => p.key === s.jiraProjectKey))
    .filter(Boolean)
    .map(
      (p, i) =>
        `(project = "${p.name}" AND Sprint = "${trackedSprints[i].name}" AND issuetype != Epic)`,
    )
    .join(" OR ");
  if (!clause) return [];
  const issues = await jiraSearch({ jql: clause, fields: IN_WINDOW_FIELDS });

  // Sub-tasks of the in-sprint tickets. Team-managed projects (e.g. TT's
  // "Subtask" type) show the parent's sprint on a sub-task but never match
  // `Sprint = ...` in JQL, so the query above silently skipped them -- and
  // every hour logged on them (16h of one engineer's sprint in Oct 2026).
  // Company-managed sub-tasks DO match the sprint JQL and are already in
  // `issues`, hence the dedupe by key.
  const seen = new Set(issues.map((i) => i.key));
  const parentKeys = issues.filter((i) => !i.fields.issuetype?.subtask).map((i) => i.key);
  for (let i = 0; i < parentKeys.length; i += SUBTASK_PARENT_CHUNK) {
    const chunk = parentKeys.slice(i, i + SUBTASK_PARENT_CHUNK);
    const subtasks = await jiraSearch({
      jql: `parent in (${chunk.join(",")}) AND issuetype in subTaskIssueTypes()`,
      fields: IN_WINDOW_FIELDS,
    });
    for (const st of subtasks) {
      if (seen.has(st.key)) continue;
      seen.add(st.key);
      issues.push(st);
    }
  }

  // The search API embeds at most 20 worklogs per issue -- page in the
  // rest for any issue with more, or its older hours silently vanish.
  for (const issue of issues) {
    const wl = issue.fields.worklog;
    if (wl && wl.total > (wl.worklogs?.length ?? 0)) {
      wl.worklogs = await fetchAllWorklogs(issue.key);
    }
  }

  return issues.map(slimIssue);
}

// Keeps each `parent in (...)` JQL comfortably under Jira's query length limit.
const SUBTASK_PARENT_CHUNK = 50;

const IN_WINDOW_FIELDS = [
  "summary",
  "status",
  "issuetype",
  "priority",
  "assignee",
  "reporter",
  "created",
  "updated",
  "resolutiondate",
  // When the ticket last changed status CATEGORY (i.e. when it became Done).
  // Populated even where Resolution never is, so it dates a ticket's
  // completion on boards whose workflows skip Resolution.
  "statuscategorychangedate",
  "timeoriginalestimate",
  "timeestimate",
  "timespent",
  "parent",
  "project",
  "worklog",
  "comment",
  "labels",
  // QA Assignee / QA Planned Hours -- created for ACX's same-ticket
  // Dev+QA effort tracking (Sept 2026), but the fields themselves are
  // instance-global and their screens are shared across ~16 projects,
  // so any project's issues MAY carry them, not just ACX's. Harmless
  // to request everywhere: null on issues where they're unset.
  QA_ASSIGNEE_FIELD,
  QA_PLANNED_HOURS_FIELD,
  CO_ASSIGNEE_FIELD,
  CO_ASSIGNEE_HOURS_FIELD,
];

async function fetchAllWorklogs(issueKey) {
  const all = [];
  let startAt = 0;
  for (;;) {
    const body = await withRetry(
      async () => {
        const res = await fetch(
          `${JIRA_BASE}/rest/api/3/issue/${issueKey}/worklog?startAt=${startAt}&maxResults=1000`,
          { headers: { Authorization: authHeader(), Accept: "application/json" } },
        );
        if (!res.ok) {
          const err = new Error(
            `Jira worklog fetch failed for ${issueKey}: ${res.status} ${await res.text()}`,
          );
          err.status = res.status;
          throw err;
        }
        return res.json();
      },
      {
        label: `Jira worklogs (${issueKey})`,
        isRetryable: (err) => isRetryableHttpStatus(err.status),
      },
    );
    all.push(...body.worklogs);
    startAt += body.worklogs.length;
    if (body.worklogs.length === 0 || startAt >= body.total) return all;
  }
}

async function fetchEpics() {
  const projectClause = JIRA_PROJECTS.map((p) => `"${p.name}"`).join(", ");
  const issues = await jiraSearch({
    jql: `project in (${projectClause}) AND issuetype = Epic ORDER BY project ASC, key ASC`,
    fields: ["summary", "status", "project", "created", "updated", "resolutiondate"],
  });
  return issues.map((issue) => ({
    key: issue.key,
    project: issue.fields.project.key,
    summary: issue.fields.summary,
    status: issue.fields.status.name,
    statusCategory: issue.fields.status.statusCategory.key,
    created: issue.fields.created,
    updated: issue.fields.updated,
    resolutiondate: issue.fields.resolutiondate ?? null,
  }));
}

/**
 * Incremental: fetch history updated strictly after `sinceIso`. Full: fetch the most recently updated `limit`.
 *
 * Filters on statusCategory = Done, NOT `resolution is not EMPTY` -- several
 * boards' workflows never set Jira's Resolution field on the way to Done
 * (confirmed live: ACX's board leaves it empty), so the old resolution-based
 * filter permanently excluded those tickets from resolved_ticket_history no
 * matter how many syncs ran. statusCategory = Done catches every genuinely
 * finished ticket regardless of that field. Cursored on `updated` (always
 * populated) rather than `resolutiondate` (frequently null on exactly the
 * tickets this filter now needs to catch) for the same reason -- see the
 * resolutiondate fallback below.
 */
async function fetchHistory({ sinceIso, limit = 500 }) {
  const projectClause = JIRA_PROJECTS.map((p) => `"${p.name}"`).join(", ");
  const jql = sinceIso
    ? `project in (${projectClause}) AND issuetype != Epic AND statusCategory = Done AND parent is not EMPTY AND updated > "${sinceIso.slice(0, 16).replace("T", " ")}" ORDER BY updated ASC`
    : `project in (${projectClause}) AND issuetype != Epic AND statusCategory = Done AND parent is not EMPTY ORDER BY updated DESC`;
  const issues = await jiraSearch({
    jql,
    fields: [
      "summary",
      "issuetype",
      "resolutiondate",
      "updated",
      "timespent",
      "assignee",
      "parent",
      "project",
    ],
    maxResults: sinceIso ? 100 : Math.min(limit, 100),
  });
  const slim = issues.map((issue) => ({
    key: issue.key,
    project: issue.fields.project.key,
    summary: issue.fields.summary,
    issuetype: issue.fields.issuetype.name,
    // Falls back to `updated` when Jira's Resolution field was never set --
    // see this function's doc comment. Still a genuine "when this was
    // finished" signal (statusCategory = Done already guarantees that),
    // just not Jira's own resolution timestamp.
    resolutiondate: issue.fields.resolutiondate ?? issue.fields.updated,
    spentSeconds: issue.fields.timespent ?? 0,
    assignee: issue.fields.assignee
      ? { accountId: issue.fields.assignee.accountId, name: issue.fields.assignee.displayName }
      : null,
    parent: issue.fields.parent
      ? { key: issue.fields.parent.key, summary: issue.fields.parent.fields?.summary }
      : null,
  }));
  return sinceIso ? slim : slim.slice(0, limit);
}

function writeJsonl(file, rows) {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
}

export async function fetchAll({ historyWatermark } = {}) {
  mkdirSync(CACHE_DIR, { recursive: true });

  const trackedSprints = await fetchTrackedSprints();
  writeFileSync(
    path.join(CACHE_DIR, "tracked-sprints.json"),
    JSON.stringify(trackedSprints, null, 2),
  );

  const issues = await fetchInWindowIssues(trackedSprints);
  writeJsonl(path.join(CACHE_DIR, "issues.raw.jsonl"), issues);

  const epics = await fetchEpics();
  writeJsonl(path.join(CACHE_DIR, "epics.raw.jsonl"), epics);

  // This run's delta only -- durable accumulation across runs lives in
  // the resolved_ticket_history table (sync.mjs upserts into it), not in
  // this file. This file previously tried to "append to the existing
  // cache" for incremental runs, which silently did nothing in CI since
  // cache/ is gitignored and every checkout starts empty.
  const history = await fetchHistory({
    sinceIso: historyWatermark,
    limit: historyWatermark ? undefined : 500,
  });
  writeJsonl(path.join(CACHE_DIR, "history.raw.jsonl"), history);

  return {
    trackedSprints,
    issueCount: issues.length,
    epicCount: epics.length,
    historyCount: history.length,
  };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  fetchAll()
    .then((summary) => console.log("Fetched:", summary))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
