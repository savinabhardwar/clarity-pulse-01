// Snapshots each person's engineering-ethos leaderboard scores (pace,
// estimate accuracy, Jira hygiene/estimate coverage, overall, and
// whether they qualified for ranking) the first time a sprint is found
// closed, into person_sprint_summaries (see 0032 migration for the full
// design rationale and known limitations). Mirrors the exact scoring
// rules in engineering-ethos/src/lib/eng-data.ts:
//   - computeSprintHours: allocated hours are the full original estimate,
//     pro-rated only for spillover tickets by subtracting hours logged
//     BEFORE this sprint started (any earlier sprint), not Jira's own
//     remaining_estimate_seconds -- that field can be, and in practice
//     has been, manually overridden independent of actual logging.
//     Hours logged DURING this sprint never reduce the figure.
//     Sprint-window-scoped logged hours, tickets over
//     OVERSIZED_TICKET_SECONDS excluded from both.
//   - computeSprintEstimateAccuracy: judged only on tickets resolved
//     inside the sprint window, spent time from worklogs dated inside it.
//   - computePaceScore + computeExpectedHoursByNow: pace is logged hours
//     against a flat 7h/workday expectation (reduced by the person's own
//     planning_availability leave), evaluated through the sprint's end --
//     never scaled by the person's own allocation, and never null.
//   - computeJiraUpdateStatus: qualifies only with zero silently-pending
//     in-progress tickets and a recent worklog/comment; "recent" here is
//     evaluated against the sprint's OWN end date, not today, since this
//     is a retrospective judgment of how that sprint ended, not of today.
// Run as a step in run-full-sync.mjs -- idempotent, only ever inserts,
// never updates an existing snapshot (see the unique constraint).
import pg from "pg";
import { pathToFileURL } from "node:url";
import { istDayStart, workdaysBetween } from "./lib/workdays.mjs";
import { QA_ROW_SUFFIX, withRoleWork } from "./lib/role-work.mjs";

const OVERSIZED_TICKET_SECONDS = 35 * 3600; // 5 workdays at this org's 7h/day sprint policy
const SPRINT_DAILY_HOURS = 7; // mirrors SPRINT_DAILY_HOURS in eng-data.ts

function toDate(v) {
  return v instanceof Date ? v : new Date(v);
}

function utcDayOnly(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function isWeekendUtc(d) {
  const day = d.getUTCDay();
  return day === 0 || day === 6;
}

// Expands planning_availability rows (date RANGE, hours = PER-DAY rate
// lost) into Map<personId, Map<utcMidnightIso, hoursLost>> -- mirrors
// buildLeaveByPersonDay in eng-data.ts exactly, so both sides key days
// identically.
export function buildLeaveByPersonDay(rows) {
  const byPerson = new Map();
  for (const r of rows) {
    const start = new Date(`${toDate(r.from_date).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const end = new Date(`${toDate(r.to_date).toISOString().slice(0, 10)}T00:00:00.000Z`);
    if (end < start) continue; // malformed row (to before from) -- ignore defensively
    const personMap = byPerson.get(r.person_id) ?? new Map();
    byPerson.set(r.person_id, personMap);
    const cur = new Date(start);
    while (cur <= end) {
      personMap.set(cur.toISOString(), (personMap.get(cur.toISOString()) ?? 0) + Number(r.hours));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  }
  return byPerson;
}

// The flat, person-independent expectation for how many hours a full
// sprint "should" have taken -- SPRINT_DAILY_HOURS per workday from the
// sprint's own start through its end, reduced by each person's recorded
// leave. Mirrors computeExpectedHoursByNow(sprintStart, sprintEnd, ...)
// evaluated at the instant the sprint closed, which is the right
// retrospective reference point: mid-sprint the live app passes
// today=now; once the sprint is over, its close IS the evaluation point.
function expectedHoursThroughSprintEnd(sprintStart, sprintEnd, leaveHoursByDay) {
  let expected = 0;
  const cur = utcDayOnly(toDate(sprintStart));
  const lastDay = utcDayOnly(toDate(sprintEnd));
  while (cur <= lastDay) {
    if (!isWeekendUtc(cur)) {
      const lost = leaveHoursByDay?.get(cur.toISOString()) ?? 0;
      expected += Math.max(SPRINT_DAILY_HOURS - lost, 0);
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return expected;
}

// Gated on EITHER table missing a row for this sprint, not just
// person_sprint_summaries -- a sprint already person-snapshotted (e.g.
// from before project_sprint_summaries existed) must still come back
// through here until its project-level rows exist too, otherwise the
// project snapshot silently never runs and, once purge-closed-sprint-
// tickets.mjs deletes the underlying tickets, can never be computed at
// all. Both inserts below are idempotent (on conflict do nothing), so
// re-running person-snapshotting for an already-snapshotted sprint here
// is a harmless no-op.
//
// Compared to the second: Jira can re-report a sprint's start without its
// milliseconds after it closes, which once got the same sprint saved twice.
async function findUnsnapshottedClosedSprints(pool) {
  const { rows } = await pool.query(`
    select s.start_date, max(s.end_date) as end_date
    from sprints s
    where s.end_date < now()
    group by s.start_date
    having not exists (
      select 1 from person_sprint_summaries pss
      where date_trunc('second', pss.sprint_start) = date_trunc('second', s.start_date)
    ) or not exists (
      select 1 from project_sprint_summaries pjs
      where date_trunc('second', pjs.sprint_start) = date_trunc('second', s.start_date)
    )
    order by s.start_date
  `);
  return rows.map((r) => ({ start: toDate(r.start_date), end: toDate(r.end_date) }));
}

// Per-ticket Jira Hygiene check -- mirrors ticketHygieneGaps in
// eng-data.ts exactly (see that function's comment for the full
// rationale). Duplicated here rather than imported since this repo and
// engineering-ethos are separate deploy targets with no shared package.
// "Went over estimate": any owned ticket (open or done -- an overrun on
// something still in flight is just as real a signal as one already
// closed) whose all-time time_spent_seconds ended up above its own
// original_estimate_seconds. Unscoped by OVERSIZED_TICKET_SECONDS/blocked
// (unlike `sized` in computeForPerson) -- those exclusions exist for
// capacity accounting, not for "did this run over," and a huge or
// blocked-then-unblocked ticket blowing its estimate is exactly the kind
// of thing worth surfacing here.
function computeOverrunTickets(owned) {
  return owned
    .filter(
      (t) =>
        (t.original_estimate_seconds ?? 0) > 0 &&
        (t.time_spent_seconds ?? 0) > t.original_estimate_seconds,
    )
    .map((t) => ({
      ticketKey: t.jira_key,
      summary: t.summary,
      estimateHours: Math.round((t.original_estimate_seconds / 3600) * 10) / 10,
      spentHours: Math.round((t.time_spent_seconds / 3600) * 10) / 10,
      overrunHours:
        Math.round(((t.time_spent_seconds - t.original_estimate_seconds) / 3600) * 10) / 10,
    }));
}

const PLACEHOLDER_PATTERNS = [/\[add your .*here\]/i, /\btbd\b/i, /\blorem ipsum\b/i, /\btodo\b/i];

// Stripped of @mentions first -- a comment that's ONLY a couple of
// mentions plus "please review" reads as near-empty even though the raw
// word count includes the mention text.
function isNearEmptyComment(text) {
  const stripped = text.replace(/@\S+/g, "").trim();
  const words = stripped.split(/\s+/).filter(Boolean);
  return words.length < 4;
}

function looksLikePlaceholder(text) {
  return PLACEHOLDER_PATTERNS.some((re) => re.test(text));
}

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "to",
  "of",
  "in",
  "on",
  "for",
  "is",
  "are",
  "this",
  "that",
  "with",
  "has",
  "have",
  "been",
  "be",
  "it",
  "as",
  "by",
  "at",
  "from",
  "was",
  "were",
  "will",
  "your",
  "you",
  "please",
  "github",
  "url",
  "pr",
  "link",
  "com",
  "https",
  "http",
]);

function keywordsOf(text) {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

// Best-effort heuristic, not a semantic judgment: a comment of real
// length that shares literally zero keywords with its own ticket's
// summary is worth a human glance. Gated on >=8 words so short PR-link-
// only comments (which legitimately share no words with the summary)
// don't get flagged -- those are caught by isNearEmptyComment instead if
// short enough, and are otherwise normal.
function looksOffTopic(commentText, ticketSummary) {
  const words = commentText.trim().split(/\s+/).filter(Boolean);
  if (words.length < 8) return false;
  const commentKw = keywordsOf(commentText);
  const summaryKw = keywordsOf(ticketSummary || "");
  if (summaryKw.size === 0 || commentKw.size === 0) return false;
  for (const w of summaryKw) if (commentKw.has(w)) return false;
  return true;
}

// Flags this person's own comments (on tickets they owned this sprint,
// posted inside the sprint window) that look like low-quality status
// updates rather than genuine ticket-specific communication. Duplicate
// detection is scoped to THIS person's comments this sprint (not
// cross-person) and keyed on the exact normalized text -- a real
// coincidental short match ("PR merged.") is unlikely at the >20-char
// floor this checks above.
function computeFlaggedComments(personId, commentsInWindow, ticketMetaById) {
  const seenTextToTicket = new Map();
  const flagged = [];
  for (const c of commentsInWindow) {
    if (c.author_person_id !== personId) continue;
    const meta = ticketMetaById.get(c.ticket_id);
    if (!meta) continue;
    const text = c.body_excerpt || "";
    const normalized = text.trim().toLowerCase();
    let reason = null;
    if (!normalized) reason = "empty comment";
    else if (isNearEmptyComment(text)) reason = "near-empty comment";
    else if (looksLikePlaceholder(text)) reason = "unfilled placeholder text left in";
    else if (normalized.length > 20) {
      const priorKey = seenTextToTicket.get(normalized);
      if (priorKey && priorKey !== meta.jiraKey) {
        reason = `identical to their own comment on ${priorKey} (likely copy-pasted)`;
      } else {
        seenTextToTicket.set(normalized, meta.jiraKey);
      }
    }
    if (!reason && looksOffTopic(text, meta.summary)) {
      reason = "shares no keywords with this ticket's summary (possibly off-topic)";
    }
    if (reason) {
      flagged.push({ ticketKey: meta.jiraKey, reason, excerpt: text.slice(0, 160) });
    }
  }
  return flagged.slice(0, 10);
}

function ticketHygieneGaps(t) {
  const gaps = [];
  if (!t.hasEstimate) gaps.push("no original estimate");
  if (t.isOversized) gaps.push("estimate over 35h (needs breakdown)");
  if (!t.hasEpic) gaps.push("no epic");
  if (!t.isToDo && !t.hasComment) gaps.push("no comment");
  if (!t.isToDo && !t.isBlocked && !t.hasWorklog) gaps.push("no worklog");
  return gaps;
}

function computeForPerson({
  personId,
  tickets,
  worklogs,
  allWorklogsForTickets,
  roleWork,
  comments,
  commentsInWindow,
  ticketMetaById,
  sprintStart,
  windowStart,
  sprintEnd,
  nameBySprintId,
  leaveByPersonDay,
}) {
  const owned = tickets.filter((t) => t.assignee_person_id === personId);
  // The board this person's own work actually lived on for this closed
  // sprint -- multiple boards close sprints on different, unaligned
  // dates (see 0047 migration), so "the sprint" isn't a single global
  // concept; it's whichever board's sprint this person was actually
  // assigned to. Undefined when they had nothing assigned at all, in
  // which case the caller skips inserting a row entirely.
  // This person's rows after splitting each ticket by role: their own tickets
  // plus the ones they QA or co-assign, each with their own planned hours and
  // worklogs. Hours and pace use these; the quality scores below stay on `owned`.
  const roleOwned = roleWork.tickets.filter((t) => t.assignee_person_id === personId);
  const firstTicket = owned[0] ?? roleOwned[0];
  const sprintName = firstTicket ? (nameBySprintId.get(firstTicket.sprint_id) ?? null) : null;
  // allocatedHours/loggedHours count BOTH open and done tickets this
  // sprint -- hours logged on something finished are still real work
  // done this sprint. A done ticket contributes its ORIGINAL estimate
  // (not remaining, which is trivially ~0 once finished -- pro-rata only
  // makes sense for work still in flight) so the denominator reflects
  // "this much work was committed to the sprint," not zero just because
  // it's done. Blocked tickets are excluded outright -- not actionable
  // regardless of effort, so they shouldn't count as capacity someone is
  // failing to use. Mirrors computeSprintHours in eng-data.ts.
  const sizedRoles = roleOwned.filter(
    (t) => (t.original_estimate_seconds ?? 0) <= OVERSIZED_TICKET_SECONDS && !t.is_blocked,
  );
  // QA rows have their own stored columns (qaAllocatedHours/qaLoggedHours below).
  const sized = sizedRoles.filter((t) => !t.id.endsWith(QA_ROW_SUFFIX));
  const doneIds = new Set(roleOwned.filter((t) => t.status_category === "done").map((t) => t.id));

  // A ticket carried over from a prior sprint has already had some of
  // its original estimate burned down there -- allocatedHours for THIS
  // sprint should reflect only what's still outstanding, computed
  // ourselves as original minus whatever was logged BEFORE this sprint
  // started (any earlier sprint, any author), rather than trusting
  // Jira's own remaining_estimate_seconds directly (observed to drift
  // from that computation in practice, via manual overrides). Hours
  // logged DURING this sprint never reduce this figure -- it's a fixed
  // "committed to this sprint" total, not something that shrinks as the
  // sprint progresses. Mirrors computeSprintHours in eng-data.ts.
  const totalLoggedByTicket = new Map();
  for (const w of roleWork.allWorklogs) {
    totalLoggedByTicket.set(w.ticket_id, (totalLoggedByTicket.get(w.ticket_id) ?? 0) + w.seconds);
  }
  const loggedThisSprintByTicket = new Map();
  for (const w of roleWork.worklogs) {
    loggedThisSprintByTicket.set(
      w.ticket_id,
      (loggedThisSprintByTicket.get(w.ticket_id) ?? 0) + w.seconds,
    );
  }
  const allocatedHours =
    sized.reduce((s, t) => {
      const original = t.original_estimate_seconds ?? 0;
      if (doneIds.has(t.id)) return s + original;
      const loggedAllTime = totalLoggedByTicket.get(t.id) ?? 0;
      const loggedThisSprint = loggedThisSprintByTicket.get(t.id) ?? 0;
      const loggedBeforeSprint = Math.max(loggedAllTime - loggedThisSprint, 0);
      return s + Math.max(original - loggedBeforeSprint, 0);
    }, 0) / 3600;
  const loggedHoursOn = (rows) => {
    const ids = new Set(rows.map((t) => t.id));
    return (
      roleWork.worklogs
        .filter(
          (w) =>
            w.author_person_id === personId &&
            ids.has(w.ticket_id) &&
            w.started_at >= windowStart &&
            w.started_at <= sprintEnd,
        )
        .reduce((s, w) => s + w.seconds, 0) / 3600
    );
  };
  // Own plus co-assigned tickets. Logged hours + QA logged hours is the total
  // pace is judged on.
  const loggedHours = loggedHoursOn(sized);

  // QA work on someone else's ticket, stored separately from the hours above.
  // Unlike allocatedHours, this does NOT pro-rate for spillover from earlier
  // sprints -- QA Planned Hours is a small, per-ticket number set once, not
  // something meaningfully "already burned down" the way a multi-day dev
  // estimate can be. Someone who QAs their own ticket has those hours in
  // allocatedHours/loggedHours already.
  const qaOwned = sizedRoles.filter((t) => t.id.endsWith(QA_ROW_SUFFIX));
  const qaAllocatedHours =
    qaOwned.reduce((s, t) => s + (t.original_estimate_seconds ?? 0), 0) / 3600;
  const qaLoggedHours = loggedHoursOn(qaOwned);

  // Same pace formula as computePaceScore + computeExpectedHoursByNow in
  // eng-data.ts: logged hours vs a FLAT, person-independent expectation
  // (7h per workday of the sprint, reduced by this person's own recorded
  // leave), evaluated through the sprint's end -- NOT scaled by the
  // person's own allocation, which let someone handed only a couple of
  // small tickets sit at 100% Pace while barely logging any real time.
  // Also never null (the old hasOpenWork gate is gone): "assigned nothing
  // and logged nothing" is itself the exact under-contribution pattern
  // this score exists to catch.
  const expectedByNow = expectedHoursThroughSprintEnd(
    sprintStart,
    sprintEnd,
    leaveByPersonDay?.get(personId),
  );
  const paceScore = Math.min(
    100,
    Math.round(((loggedHours + qaLoggedHours) / Math.max(expectedByNow, 1)) * 100),
  );

  // Jira Hygiene: multi-criteria check via ticketHygieneGaps, across
  // every ticket owned this sprint (open AND done -- `tickets` here was
  // never filtered by status_category, unlike the live app's
  // useOpenTickets, so done tickets are already included). hasWorklog is
  // "ever" (allWorklogsForTickets, unscoped by date), matching
  // get_person_detail's semantics -- not the sprint-window-scoped
  // `worklogs` used for pace/logging discipline above.
  const ticketsWithWorklogEver = new Set(allWorklogsForTickets.map((w) => w.ticket_id));
  const ticketsWithCommentEver = new Set(comments.map((c) => c.ticket_id));
  const hygieneScore =
    owned.length > 0
      ? Math.round(
          (100 *
            owned.filter(
              (t) =>
                ticketHygieneGaps({
                  hasEstimate: t.original_estimate_seconds !== null,
                  isOversized: (t.original_estimate_seconds ?? 0) > OVERSIZED_TICKET_SECONDS,
                  hasEpic: t.epic_id !== null,
                  hasComment: ticketsWithCommentEver.has(t.id),
                  hasWorklog: ticketsWithWorklogEver.has(t.id),
                  isToDo: t.status_category === "new" && !t.is_blocked,
                  isBlocked: t.is_blocked,
                }).length === 0,
            ).length) /
            owned.length,
        )
      : null;

  // Logging discipline -- mirrors computeSprintHours' loggingScore in
  // eng-data.ts. Pool (2026-12-21, user decision): every ticket they own
  // in this sprint EXCEPT To Do and Blocked, so Done/Testing/Review count
  // too, not just what was In Progress at close. Two carry-over cases
  // drop out instead of counting as misses: a Done ticket whose work was
  // all logged in an earlier sprint (nothing new to log), and a Testing
  // ticket with no worklog from anyone this sprint. A Done ticket never
  // logged at all still counts -- that's "closed without logging".
  const startMs = new Date(sprintStart).getTime();
  const endMs = new Date(sprintEnd).getTime();
  const logDatesByTicket = new Map();
  for (const w of allWorklogsForTickets) {
    const list = logDatesByTicket.get(w.ticket_id);
    const ms = new Date(w.started_at).getTime();
    if (list) list.push(ms);
    else logDatesByTicket.set(w.ticket_id, [ms]);
  }
  const loggingPool = owned.filter((t) => {
    if (t.status_category === "new" || t.is_blocked) return false;
    const dates = logDatesByTicket.get(t.id) ?? [];
    const loggedDuring = dates.some((ms) => ms >= startMs && ms <= endMs);
    if (t.status_category === "done") {
      const loggedBefore = dates.some((ms) => ms < startMs);
      return !(loggedBefore && !loggedDuring);
    }
    if (t.status === "Testing") return loggedDuring;
    return true;
  });
  const ticketsLoggedByPersonInWindow = new Set(
    worklogs
      .filter(
        (w) =>
          w.author_person_id === personId &&
          w.started_at >= sprintStart &&
          w.started_at <= sprintEnd,
      )
      .map((w) => w.ticket_id),
  );
  const loggingScore =
    loggingPool.length > 0
      ? Math.round(
          (100 * loggingPool.filter((t) => ticketsLoggedByPersonInWindow.has(t.id)).length) /
            loggingPool.length,
        )
      : null;

  // Estimate accuracy: tickets resolved inside this window, spent time
  // from the ticket's own all-time time_spent_seconds (Jira's own
  // tracked total), not a worklog-date-window sum. Mirrors
  // computeSprintEstimateAccuracy in eng-data.ts -- per ticket, accuracy
  // is min(spent,est)/max(spent,est) (symmetric, so an overrun pulls the
  // score down instead of being silently excluded), pooled across
  // tickets weighted by size.
  const doneInWindow = owned.filter(
    (t) =>
      t.status_category === "done" &&
      t.resolved_at &&
      t.resolved_at >= windowStart &&
      t.resolved_at <= sprintEnd,
  );
  let matchedSeconds = 0;
  let totalSeconds = 0;
  for (const t of doneInWindow) {
    const est = t.original_estimate_seconds ?? 0;
    const spent = t.time_spent_seconds ?? 0;
    if (est <= 0 || est > OVERSIZED_TICKET_SECONDS || spent <= 0) continue;
    matchedSeconds += Math.min(spent, est);
    totalSeconds += Math.max(spent, est);
  }
  const estimateScore = totalSeconds > 0 ? Math.round((matchedSeconds / totalSeconds) * 100) : null;

  // Pace is always a real number now (never null), so it always counts;
  // estimate accuracy/hygiene/logging stay excluded when null since
  // "haven't finished a ticket" or "no in-progress ticket" legitimately
  // can be blameless.
  const otherTerms = [estimateScore, hygieneScore, loggingScore].filter((s) => s !== null);
  const terms = [paceScore, ...otherTerms];
  const rawOverallScore = Math.round(terms.reduce((a, b) => a + b, 0) / terms.length);

  // Jira update status, judged as of the sprint's own end date -- did
  // this person leave any in-progress ticket completely untouched, and
  // when was their last worklog/comment relative to when the sprint
  // actually ended.
  let jiraQualifies = false;
  let jiraStatusTag = null;
  if (owned.length === 0 && roleOwned.length === 0) {
    jiraStatusTag = "Nothing assigned this sprint";
  } else {
    const wip = owned.filter((t) => t.status_category === "indeterminate");
    const ticketsWithWorklog = new Set(worklogs.map((w) => w.ticket_id));
    const ticketsWithComment = new Set(comments.map((c) => c.ticket_id));
    const pending = wip.filter(
      (t) => !ticketsWithWorklog.has(t.id) && !ticketsWithComment.has(t.id),
    );
    if (pending.length > 0) {
      const maxDays = Math.max(
        ...pending.map((t) => workdaysBetween(toDate(t.updated_at), sprintEnd)),
      );
      jiraStatusTag = `Pending updates on ${pending.length} ticket${pending.length === 1 ? "" : "s"} (${maxDays} working day${maxDays === 1 ? "" : "s"} since last touched)`;
    } else {
      let lastActivity = null;
      for (const w of worklogs) {
        if (w.author_person_id !== personId) continue;
        if (!lastActivity || w.started_at > lastActivity) lastActivity = w.started_at;
      }
      for (const c of comments) {
        if (c.author_person_id !== personId) continue;
        if (!lastActivity || c.created_at > lastActivity) lastActivity = c.created_at;
      }
      const idleWorkdays = lastActivity ? workdaysBetween(lastActivity, sprintEnd) : null;
      if (idleWorkdays === null) jiraStatusTag = "No Jira updates";
      else if (idleWorkdays > 1) jiraStatusTag = `No Jira updates in ${idleWorkdays} working days`;
      else jiraQualifies = true;
    }
  }

  // Not-updating-Jira docks the Overall score itself (mirrors
  // applyJiraUpdatePenalty in eng-data.ts) -- not just the ranking
  // position -- since a decent pace/estimate/hygiene average shouldn't
  // still read as high for someone who wasn't trustworthy on this
  // sprint's own data.
  const overallScore = jiraQualifies ? rawOverallScore : Math.round(rawOverallScore * 0.5);

  return {
    paceScore,
    estimateScore,
    hygieneScore,
    loggingScore,
    overallScore,
    allocatedHours: Math.round(allocatedHours * 10) / 10,
    loggedHours: Math.round(loggedHours * 10) / 10,
    qaAllocatedHours: Math.round(qaAllocatedHours * 10) / 10,
    qaLoggedHours: Math.round(qaLoggedHours * 10) / 10,
    expectedHours: expectedByNow,
    jiraQualifies,
    jiraStatusTag,
    sprintName,
    overrunTickets: computeOverrunTickets(owned),
    flaggedComments: computeFlaggedComments(personId, commentsInWindow, ticketMetaById),
  };
}

// Project-level counterpart to computeForPerson -- one row per project
// that had tickets in this sprint, so purge-closed-sprint-tickets.mjs has
// somewhere durable to preserve project history before deleting the
// underlying ticket rows. A ticket created before the sprint started
// counts as spillover into it (carried-over work), mirroring the same
// "was this already in flight before this sprint" signal the person-level
// pace/allocated-hours math uses remaining_estimate_seconds for.
function computeForProject({ tickets, sprintStart, sprintEnd }) {
  const sized = tickets.filter(
    (t) => (t.original_estimate_seconds ?? 0) <= OVERSIZED_TICKET_SECONDS,
  );
  const hoursEstimated = sized.reduce((s, t) => s + (t.original_estimate_seconds ?? 0), 0) / 3600;
  const hoursLogged = sized.reduce((s, t) => s + (t.time_spent_seconds ?? 0), 0) / 3600;
  const ticketsCompleted = tickets.filter(
    (t) =>
      t.status_category === "done" &&
      t.resolved_at &&
      t.resolved_at >= sprintStart &&
      t.resolved_at <= sprintEnd,
  ).length;
  const spilloverTickets = tickets.filter((t) => t.created_at && t.created_at < sprintStart).length;
  return {
    ticketsTotal: tickets.length,
    ticketsCompleted,
    hoursEstimated: Math.round(hoursEstimated * 10) / 10,
    hoursLogged: Math.round(hoursLogged * 10) / 10,
    spilloverTickets,
  };
}

// Exported for tests.
export { computeForPerson };

export async function snapshotClosedSprints(databaseUrl) {
  const { Pool } = pg;
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false },
  });
  let totalInserted = 0;
  try {
    const closedSprints = await findUnsnapshottedClosedSprints(pool);
    if (closedSprints.length === 0) {
      console.log("[snapshot-sprint-summary] no newly-closed sprints to snapshot");
      return { sprintsSnapshotted: 0, rowsInserted: 0, projectRowsInserted: 0 };
    }

    const { rows: people } = await pool.query(
      `select id from people where active and not excluded`,
    );
    let totalProjectRowsInserted = 0;

    for (const sprint of closedSprints) {
      const sprintStart = sprint.start;
      const sprintEnd = sprint.end;
      // When work started counting: the whole first day, however late the
      // sprint was started in Jira. sprintStart stays the raw value because
      // it's the key rows are matched and stored on.
      const windowStart = istDayStart(sprintStart);

      const { rows: tickets } = await pool.query(
        `select id, jira_key, summary, assignee_person_id, qa_assignee_person_id, qa_planned_seconds, co_assignee_person_ids, co_assignee_planned_seconds, epic_id, status, status_category, is_blocked, original_estimate_seconds, remaining_estimate_seconds,
                time_spent_seconds, resolved_at, updated_at, created_at, sprint_id
         from tickets
         where sprint_id in (select id from sprints where start_date = $1)`,
        [sprintStart],
      );
      const ticketMetaById = new Map(
        tickets.map((t) => [t.id, { jiraKey: t.jira_key, summary: t.summary }]),
      );
      // Which literal board/sprint each person's tickets actually sat
      // in, for sprintName -- see computeForPerson.
      const { rows: sprintRowsForGroup } = await pool.query(
        `select id, name from sprints where start_date = $1`,
        [sprintStart],
      );
      const nameBySprintId = new Map(sprintRowsForGroup.map((r) => [r.id, r.name]));
      const { rows: worklogs } = await pool.query(
        `select w.ticket_id, w.author_person_id, w.started_at, w.seconds
         from worklogs w
         where w.started_at >= $1 and w.started_at <= $2`,
        [windowStart, sprintEnd],
      );
      // Unscoped by date -- used both for hygiene's hasWorklog check
      // ("was this ticket ever logged against", not "logged against
      // within this sprint's window" -- that's what the sprint-scoped
      // `worklogs` above is for) and for allocatedHours' pro-rata
      // (original estimate minus ALL-TIME logged, so seconds is needed
      // here too).
      const { rows: allWorklogsForTickets } = await pool.query(
        `select w.ticket_id, w.author_person_id, w.seconds, w.started_at from worklogs w
         join tickets tk on tk.id = w.ticket_id
         where tk.sprint_id in (select id from sprints where start_date = $1)`,
        [sprintStart],
      );
      const { rows: comments } = await pool.query(
        `select tc.ticket_id, tc.author_person_id, tc.created_at from ticket_comments tc`,
      );
      // Sprint-window-scoped, WITH body text -- separate from `comments`
      // above (unscoped, no body, only used for hygiene's "commented
      // ever" existence check) because computeFlaggedComments needs the
      // actual text of what this person wrote DURING this sprint on
      // tickets they owned then, not every comment on every ticket ever.
      const { rows: commentsInWindow } = await pool.query(
        `select tc.ticket_id, tc.author_person_id, tc.created_at, tc.body_excerpt
         from ticket_comments tc
         join tickets tk on tk.id = tc.ticket_id
         where tk.sprint_id in (select id from sprints where start_date = $1)
           and tc.created_at >= $2 and tc.created_at <= $3`,
        [sprintStart, windowStart, sprintEnd],
      );
      // Leave recorded for this window (planning_availability rows
      // overlapping it) -- reduces the flat pace expectation per day,
      // exactly as computeExpectedHoursByNow does in the live app.
      const { rows: leaveRows } = await pool.query(
        `select person_id, from_date, to_date, hours from planning_availability
         where to_date >= $1::date and from_date <= $2::date`,
        [sprintStart, sprintEnd],
      );
      const leaveByPersonDay = buildLeaveByPersonDay(leaveRows);
      // Split on all-time worklogs so a role row exists whenever that person ever
      // logged on the ticket, then retag the sprint-window ones the same way.
      const { done: roleTickets, worklogs: roleAllWorklogs } = withRoleWork({
        open: [],
        done: tickets,
        worklogs: allWorklogsForTickets,
      });
      const roleWork = {
        tickets: roleTickets,
        allWorklogs: roleAllWorklogs,
        worklogs: withRoleWork({ open: [], done: tickets, worklogs }).worklogs,
      };

      const summaryRows = people
        .map((p) => {
          const s = computeForPerson({
            personId: p.id,
            tickets,
            worklogs,
            allWorklogsForTickets,
            roleWork,
            comments,
            commentsInWindow,
            ticketMetaById,
            sprintStart,
            windowStart,
            sprintEnd,
            nameBySprintId,
            leaveByPersonDay,
          });
          return { personId: p.id, ...s };
        })
        // Every closed sprint on every board used to get snapshotted for
        // EVERY person, regardless of whether they had anything to do
        // with that board -- producing a "Nothing assigned this sprint"
        // row for each unrelated board's sprint that happened to close
        // around the same time. That's pure noise (see 0047 migration),
        // so it's never inserted going forward.
        .filter((s) => s.jiraStatusTag !== "Nothing assigned this sprint");

      for (const s of summaryRows) {
        await pool.query(
          `insert into person_sprint_summaries
             (person_id, sprint_start, sprint_end, pace_score, estimate_score, hygiene_score,
              logging_score, overall_score, allocated_hours, logged_hours, qa_allocated_hours, qa_logged_hours,
              jira_qualifies, jira_status_tag, sprint_name, overrun_tickets, flagged_comments, expected_hours)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           on conflict (person_id, sprint_start) do nothing`,
          [
            s.personId,
            sprintStart,
            sprintEnd,
            s.paceScore,
            s.estimateScore,
            s.hygieneScore,
            s.loggingScore,
            s.overallScore,
            s.allocatedHours,
            s.loggedHours,
            s.qaAllocatedHours,
            s.qaLoggedHours,
            s.jiraQualifies,
            s.jiraStatusTag,
            s.sprintName,
            JSON.stringify(s.overrunTickets),
            JSON.stringify(s.flaggedComments),
            s.expectedHours,
          ],
        );
        totalInserted++;
      }
      console.log(
        `[snapshot-sprint-summary] snapshotted sprint starting ${sprintStart.toISOString()} -- ${summaryRows.length} people`,
      );

      // Project-level: group this sprint's tickets by conceptual project
      // (via epic -> epics.project_id), same grouping the rest of the app
      // already uses for project_contributors/project_updates.
      const { rows: epicRows } = await pool.query(
        `select id, project_id from epics where project_id is not null`,
      );
      const projectIdByEpicId = new Map(epicRows.map((r) => [r.id, r.project_id]));
      const ticketsByProject = new Map();
      for (const t of tickets) {
        const projectId = t.epic_id ? projectIdByEpicId.get(t.epic_id) : null;
        if (!projectId) continue;
        if (!ticketsByProject.has(projectId)) ticketsByProject.set(projectId, []);
        ticketsByProject.get(projectId).push(t);
      }
      for (const [projectId, projectTickets] of ticketsByProject) {
        const s = computeForProject({
          tickets: projectTickets,
          sprintStart: windowStart,
          sprintEnd,
        });
        await pool.query(
          `insert into project_sprint_summaries
             (project_id, sprint_start, sprint_end, tickets_total, tickets_completed, hours_estimated, hours_logged, spillover_tickets)
           values ($1,$2,$3,$4,$5,$6,$7,$8)
           on conflict (project_id, sprint_start) do nothing`,
          [
            projectId,
            sprintStart,
            sprintEnd,
            s.ticketsTotal,
            s.ticketsCompleted,
            s.hoursEstimated,
            s.hoursLogged,
            s.spilloverTickets,
          ],
        );
        totalProjectRowsInserted++;
      }
      console.log(
        `[snapshot-sprint-summary] snapshotted sprint starting ${sprintStart.toISOString()} -- ${ticketsByProject.size} project(s)`,
      );
    }
    return {
      sprintsSnapshotted: closedSprints.length,
      rowsInserted: totalInserted,
      projectRowsInserted: totalProjectRowsInserted,
    };
  } finally {
    await pool.end();
  }
}

// pathToFileURL (not a plain "file://" + path template) so this works
// on Windows too, where process.argv[1] is a backslash-separated path,
// not a URL.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const result = await snapshotClosedSprints(databaseUrl);
  console.log("[snapshot-sprint-summary] done:", result);
}
