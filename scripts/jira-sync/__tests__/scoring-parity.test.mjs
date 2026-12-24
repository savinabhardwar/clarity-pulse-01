// Guards against the two scoring implementations silently drifting apart.
//
// engineering-ethos/src/lib/eng-data.ts (the live dashboard) and
// scripts/jira-sync/snapshot-sprint-summary.mjs (this repo's per-sprint
// snapshot) both reimplement the SAME pace/estimate/hygiene/logging/
// overall scoring rules -- one for "right now, mid-sprint", one for "this
// sprint, now that it's closed". They live in two separate repos with two
// separate deploy targets (a Cloudflare Worker vs GitHub Actions), so
// there's no single module either can import at runtime -- the mirroring
// is maintained by hand. THIS test is the tripwire for that: it feeds one
// shared fixture through both implementations at the moment the sprint
// closes (now === sprintEnd, so the live "current" checks and the
// snapshot's "retrospective" checks are evaluating the exact same instant)
// and asserts they agree on every score.
//
// Not part of either repo's CI -- GitHub Actions for this repo only checks
// out this repo, not engineering-ethos, so it has no way to run this.
// Run it by hand (`node scripts/jira-sync/__tests__/scoring-parity.test.mjs`)
// whenever either side's scoring math changes, from a working copy that has
// engineering-ethos checked out as a sibling directory (as it is in this
// project's actual dev environment).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeForPerson, snapshotClosedSprints } from "../snapshot-sprint-summary.mjs";

import { withRoleWork } from "../lib/role-work.mjs";
import { istDayStart } from "../lib/workdays.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENG_DATA_PATH = path.resolve(__dirname, "../../../engineering-ethos/src/lib/eng-data.ts");

async function loadEngData() {
  try {
    return await import(pathToFileURL(ENG_DATA_PATH).href);
  } catch (err) {
    console.warn(
      `[scoring-parity] Skipping: couldn't load ${ENG_DATA_PATH} (${err.message}). ` +
        "This test needs engineering-ethos checked out as a sibling directory.",
    );
    return null;
  }
}

// Re-derive computeForPerson's inputs the same way run-full-sync.mjs's
// caller would, but in-memory -- no DB. Kept in this file (not exported
// from snapshot-sprint-summary.mjs) since it's test-only wiring.
function buildFixture() {
  const sprintStart = new Date("2026-07-27T00:00:00.000Z"); // Monday
  const sprintEnd = new Date("2026-08-07T00:00:00.000Z"); // Friday, 10 workdays later
  const personId = "person-1";

  const tickets = [
    // Spillover ticket: original 7h, with 4h already logged in a PRIOR
    // sprint (see allTimeWorklogs below) -- pro-rata should charge this
    // sprint for 3h (7-4), computed ourselves from all-time logged
    // hours, not from remaining_estimate_seconds (left populated with a
    // deliberately-wrong value here to prove that field is ignored).
    // Has an epic, no comment -- a real hygiene gap (it's in progress,
    // so it needs one).
    {
      id: "t-spillover",
      assignee_person_id: personId,
      status_category: "indeterminate",
      is_blocked: false,
      epic_id: "epic-1",
      original_estimate_seconds: 7 * 3600,
      remaining_estimate_seconds: 999 * 3600,
      resolved_at: null,
      updated_at: "2026-08-03T00:00:00.000Z",
    },
    // Oversized ticket -- excluded from allocated/logged entirely, but
    // still checked for hygiene (isOversized itself is a gap).
    {
      id: "t-oversized",
      assignee_person_id: personId,
      status_category: "indeterminate",
      is_blocked: false,
      epic_id: "epic-1",
      original_estimate_seconds: 40 * 3600,
      remaining_estimate_seconds: 34 * 3600,
      resolved_at: null,
      updated_at: "2026-08-04T00:00:00.000Z",
    },
    // Completed ticket, finished inside the sprint window with a real
    // estimate -- feeds estimate accuracy AND hygiene (done tickets count
    // toward hygiene even though excluded from allocated/logged hours).
    // No epic -- a real hygiene gap.
    {
      id: "t-done",
      assignee_person_id: personId,
      status_category: "done",
      is_blocked: false,
      epic_id: null,
      original_estimate_seconds: 4 * 3600,
      remaining_estimate_seconds: 0,
      // Ticket's own all-time tracked total (Jira's time_spent_seconds),
      // matching its worklog below -- estimate accuracy now reads this
      // directly instead of summing worklogs inside a date window.
      time_spent_seconds: 2 * 3600,
      // Date object, not an ISO string -- matches what `pg` hands back
      // for timestamptz columns; the snapshot side compares this
      // directly (>=/<=) against sprintStart/sprintEnd (also Dates), and
      // a string there silently coerces to NaN and always fails.
      resolved_at: new Date("2026-08-05T00:00:00.000Z"),
      updated_at: "2026-08-05T00:00:00.000Z",
    },
    // Done, but all its work was logged in a PRIOR sprint -- carried over
    // and closed now. Dropped from the loggingScore pool, not a miss.
    {
      id: "t-done-carried",
      assignee_person_id: personId,
      status_category: "done",
      is_blocked: false,
      epic_id: "epic-1",
      original_estimate_seconds: 2 * 3600,
      remaining_estimate_seconds: 0,
      time_spent_seconds: 2 * 3600,
      resolved_at: new Date("2026-07-28T00:00:00.000Z"),
      updated_at: "2026-07-28T00:00:00.000Z",
    },
    // Done with no worklog ever -- "closed without logging", a miss.
    {
      id: "t-done-unlogged",
      assignee_person_id: personId,
      status_category: "done",
      is_blocked: false,
      epic_id: "epic-1",
      original_estimate_seconds: 1 * 3600,
      remaining_estimate_seconds: 0,
      time_spent_seconds: null,
      resolved_at: new Date("2026-08-04T00:00:00.000Z"),
      updated_at: "2026-08-04T00:00:00.000Z",
    },
    // To Do -- never in the loggingScore pool.
    {
      id: "t-todo",
      assignee_person_id: personId,
      status_category: "new",
      is_blocked: false,
      epic_id: "epic-1",
      original_estimate_seconds: 3 * 3600,
      remaining_estimate_seconds: 3 * 3600,
      resolved_at: null,
      updated_at: "2026-07-27T00:00:00.000Z",
    },
  ];

  // started_at/created_at as Date objects, not ISO strings -- matches
  // what `pg` actually hands back for timestamptz columns in production.
  // computeForPerson (the real snapshot implementation) compares these
  // with plain >=/<= against sprintStart/sprintEnd (also Dates); a string
  // there silently coerces to NaN and the comparison is always false.
  const worklogs = [
    {
      ticket_id: "t-spillover",
      author_person_id: personId,
      started_at: new Date("2026-08-06T00:00:00.000Z"),
      seconds: 1 * 3600,
    },
    {
      ticket_id: "t-oversized",
      author_person_id: personId,
      started_at: new Date("2026-08-06T00:00:00.000Z"),
      seconds: 5 * 3600,
    },
    {
      ticket_id: "t-done",
      author_person_id: personId,
      started_at: new Date("2026-08-05T00:00:00.000Z"),
      seconds: 2 * 3600,
    },
  ];

  const comments = [
    {
      ticket_id: "t-spillover",
      author_person_id: personId,
      created_at: new Date("2026-08-06T00:00:00.000Z"),
    },
  ];

  // Logged in a PRIOR sprint, well before sprintStart -- excluded from
  // the sprint-window-scoped `worklogs` above (so it doesn't count
  // toward loggedHours/pace/logging-discipline for THIS sprint), but
  // included in allWorklogs (all-time, any sprint) so it correctly
  // reduces t-spillover's pro-rata allocatedHours for this sprint.
  const priorSprintWorklogs = [
    {
      ticket_id: "t-spillover",
      author_person_id: personId,
      started_at: new Date("2026-07-10T00:00:00.000Z"),
      seconds: 4 * 3600,
    },
    {
      ticket_id: "t-done-carried",
      author_person_id: personId,
      started_at: new Date("2026-07-20T00:00:00.000Z"),
      seconds: 2 * 3600,
    },
  ];
  const allWorklogs = [...worklogs, ...priorSprintWorklogs];

  return { sprintStart, sprintEnd, personId, tickets, worklogs, allWorklogs, comments };
}

test("live and snapshot scoring agree at the moment a sprint closes", async () => {
  const engData = await loadEngData();
  if (!engData) return; // environment doesn't have the sibling repo -- see loadEngData

  const { sprintStart, sprintEnd, personId, tickets, worklogs, allWorklogs, comments } =
    buildFixture();
  const now = sprintEnd; // evaluate the live path at the exact instant the sprint closes

  // --- snapshot-sprint-summary.mjs's computeForPerson is only reachable
  // through the DB-backed snapshotClosedSprints, so duplicate its handful
  // of pure lines here rather than stand up a database for this test.
  // If this drifts from computeForPerson itself, that's its own bug this
  // test can't catch -- it only catches drift between the two REPOS.
  const OVERSIZED_TICKET_SECONDS = 35 * 3600;

  // Mirrors ticketHygieneGaps in eng-data.ts exactly (see that function's
  // comment for the rationale) -- duplicated per-repo like the rest of
  // this test's inline snapshot logic.
  function ticketHygieneGapsInline(t) {
    const gaps = [];
    if (!t.hasEstimate) gaps.push("no original estimate");
    if (t.isOversized) gaps.push("estimate over 35h (needs breakdown)");
    if (!t.hasEpic) gaps.push("no epic");
    if (!t.isToDo && !t.hasComment) gaps.push("no comment");
    if (!t.isToDo && !t.isBlocked && !t.hasWorklog) gaps.push("no worklog");
    return gaps;
  }

  function computeForPersonInline() {
    const owned = tickets.filter((t) => t.assignee_person_id === personId);
    // allocatedHours/loggedHours count BOTH open and done tickets --
    // hours logged on something finished are still real work done this
    // sprint. A done ticket contributes its ORIGINAL estimate (not
    // remaining, which is trivially ~0 once finished -- pro-rata still
    // applies to open tickets exactly as before, just not to done ones).
    // estimateCoverage stays open-tickets-only, matching eng-data.ts's
    // narrower "Estimate coverage" metric. hygieneScore below uses the
    // FULL `owned` (open + done).
    const ownedOpen = owned.filter((t) => t.status_category !== "done");
    // Blocked tickets excluded too -- not actionable regardless of
    // effort, so they shouldn't count as capacity someone is failing to
    // use.
    const sized = owned.filter(
      (t) => (t.original_estimate_seconds ?? 0) <= OVERSIZED_TICKET_SECONDS && !t.is_blocked,
    );
    const sizedIds = new Set(sized.map((t) => t.id));
    const doneIds = new Set(owned.filter((t) => t.status_category === "done").map((t) => t.id));
    // Pro-rata via original minus logged BEFORE this sprint (any earlier
    // sprint), not ALL-TIME logged and not remaining_estimate_seconds --
    // hours logged DURING this sprint never reduce allocatedHours.
    // Mirrors snapshot-sprint-summary.mjs's computeForPerson and
    // eng-data.ts's computeSprintHours.
    const totalLoggedByTicket = new Map();
    for (const w of allWorklogs) {
      totalLoggedByTicket.set(w.ticket_id, (totalLoggedByTicket.get(w.ticket_id) ?? 0) + w.seconds);
    }
    const loggedThisSprintByTicket = new Map();
    for (const w of worklogs) {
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
    const loggedSeconds = worklogs
      .filter(
        (w) =>
          w.author_person_id === personId &&
          sizedIds.has(w.ticket_id) &&
          w.started_at >= sprintStart &&
          w.started_at <= sprintEnd,
      )
      .reduce((s, w) => s + w.seconds, 0);
    const loggedHours = loggedSeconds / 3600;
    // Pace mirrors eng-data.ts's computePaceScore + computeExpectedHoursByNow:
    // logged hours vs a FLAT 7h/workday expectation through sprint end
    // (reduced by leave -- the fixture records none), never scaled by the
    // person's own allocation, never null.
    const SPRINT_DAILY_HOURS = 7;
    let expectedByNow = 0;
    for (
      const cur = new Date(sprintStart);
      cur <= sprintEnd;
      cur.setUTCDate(cur.getUTCDate() + 1)
    ) {
      const day = cur.getUTCDay();
      if (day !== 0 && day !== 6) expectedByNow += SPRINT_DAILY_HOURS;
    }
    const paceScore = Math.min(100, Math.round((loggedHours / Math.max(expectedByNow, 1)) * 100));
    const estimateCoverage =
      ownedOpen.length > 0
        ? Math.round(
            (100 * ownedOpen.filter((t) => t.original_estimate_seconds !== null).length) /
              ownedOpen.length,
          )
        : null;
    // hasWorklog/hasComment are "ever" (unscoped by date) -- matching
    // allWorklogsForTickets/comments in the real snapshot script.
    const ticketsWithWorklogEver = new Set(allWorklogs.map((w) => w.ticket_id));
    const ticketsWithCommentEver = new Set(comments.map((c) => c.ticket_id));
    const hygieneScore =
      owned.length > 0
        ? Math.round(
            (100 *
              owned.filter(
                (t) =>
                  ticketHygieneGapsInline({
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
    // Mirrors the snapshot's loggingPool: every owned ticket except To Do
    // and Blocked, minus a Done ticket fully logged in an earlier sprint
    // and a Testing ticket nobody logged on this sprint.
    const startMs = sprintStart.getTime();
    const endMs = sprintEnd.getTime();
    const loggingPool = owned.filter((t) => {
      if (t.status_category === "new" || t.is_blocked) return false;
      const dates = allWorklogs
        .filter((w) => w.ticket_id === t.id)
        .map((w) => new Date(w.started_at).getTime());
      const loggedDuring = dates.some((ms) => ms >= startMs && ms <= endMs);
      if (t.status_category === "done") {
        const loggedBefore = dates.some((ms) => ms < startMs);
        return !(loggedBefore && !loggedDuring);
      }
      if (t.status === "Testing") return loggedDuring;
      return true;
    });
    const loggedTicketIds = new Set(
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
            (100 * loggingPool.filter((t) => loggedTicketIds.has(t.id)).length) /
              loggingPool.length,
          )
        : null;

    // Estimate accuracy: min(spent,est)/max(spent,est) pooled across
    // tickets resolved inside this window, spent read from the ticket's
    // own all-time time_spent_seconds -- mirrors computeSprintEstimateAccuracy
    // in eng-data.ts exactly (symmetric, so an overrun pulls the score
    // down instead of being excluded).
    const doneInWindow = owned.filter(
      (t) =>
        t.status_category === "done" &&
        t.resolved_at &&
        t.resolved_at >= sprintStart &&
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
    const estimateScore =
      totalSeconds > 0 ? Math.round((matchedSeconds / totalSeconds) * 100) : null;

    return {
      paceScore,
      estimateCoverage,
      hygieneScore,
      loggingScore,
      estimateScore,
      allocatedHours: Math.round(allocatedHours),
      loggedHours: Math.round(loggedHours),
    };
  }

  const snapshotResult = computeForPersonInline();

  // --- live path (engineering-ethos). doneTickets split out separately
  // -- useOpenTickets() excludes status_category='done' entirely, but
  // useSprintDoneTickets() fetches it back for hygiene (see
  // useEmployees.ts). computeSprintHours now judges "logged this sprint"
  // per ticket against its own sprint's start_date (not a separately
  // pre-filtered worklogs list), so it takes `sprints` instead --
  // allWorklogs/allComments stay unscoped by date, matching
  // useAllWorklogs()/useAllComments().
  const activeSprintIds = new Set(["sprint-1"]);
  const liveTicketsAll = tickets.map((t) => ({
    ...t,
    sprint_id: "sprint-1",
    jira_key: t.id.toUpperCase(),
    summary: "x",
    status: "x",
  }));
  const liveOpenTickets = liveTicketsAll.filter((t) => t.status_category !== "done");
  const liveDoneTickets = liveTicketsAll.filter((t) => t.status_category === "done");
  const liveSprints = [
    {
      id: "sprint-1",
      jira_project_id: "p",
      name: "S",
      state: "active",
      start_date: sprintStart.toISOString(),
      end_date: sprintEnd.toISOString(),
    },
  ];

  const liveResult = engData.computeSprintHours(
    liveOpenTickets,
    liveDoneTickets,
    liveSprints,
    allWorklogs,
    comments,
    personId,
    activeSprintIds,
  );

  assert.equal(
    liveResult.allocatedHours,
    snapshotResult.allocatedHours,
    "allocatedHours (pro-rata spillover + oversized exclusion) must match",
  );
  assert.equal(liveResult.loggedHours, snapshotResult.loggedHours, "loggedHours must match");
  assert.equal(
    liveResult.estimateCoverage,
    snapshotResult.estimateCoverage,
    "estimateCoverage must match",
  );
  assert.equal(
    liveResult.hygieneScore,
    snapshotResult.hygieneScore,
    "hygieneScore (multi-criteria) must match",
  );
  assert.equal(liveResult.loggingScore, snapshotResult.loggingScore, "loggingScore must match");
  // 3 of 4: spillover, oversized, t-done logged; t-done-unlogged missed;
  // t-done-carried and t-todo out of the pool.
  assert.equal(
    snapshotResult.loggingScore,
    75,
    "loggingScore pool: all but To Do/Blocked/carried-over",
  );

  // --- estimate accuracy, using engData's own computeSprintEstimateAccuracy
  // -- completedTickets shaped like CompletedTicketRow (id,
  // assignee_person_id, original_estimate_seconds, time_spent_seconds,
  // sprint_id -- the sprint-scoping check reads it off each ticket).
  const liveCompletedTickets = liveDoneTickets
    .filter((t) => t.resolved_at && new Date(t.resolved_at) >= sprintStart)
    .map((t) => ({
      id: t.id,
      assignee_person_id: t.assignee_person_id,
      original_estimate_seconds: t.original_estimate_seconds,
      time_spent_seconds: t.time_spent_seconds ?? null,
      resolved_at: t.resolved_at,
      sprint_id: t.sprint_id,
    }));
  // computeSprintEstimateAccuracy now scopes tickets to their own sprint
  // (sprints + activeSprintIds args) -- the fixture has a single tracked,
  // active sprint, so the scoping is a no-op here and the parity check
  // stays meaningful.
  const liveEstimateScores = engData.computeSprintEstimateAccuracy(
    liveCompletedTickets,
    new Set([personId]),
    liveSprints,
    activeSprintIds,
  );
  assert.equal(
    liveEstimateScores.get(personId) ?? null,
    snapshotResult.estimateScore,
    "estimateScore (symmetric min/max accuracy) must match",
  );

  // --- pace: live's flat expectation via computeExpectedHoursByNow
  // evaluated at now=sprintEnd (no leave in the fixture) must equal the
  // snapshot side's inline 7h/workday sum through sprint end.
  const expectedByNow = engData.computeExpectedHoursByNow(sprintStart, now, undefined);
  const livePaceScore = engData.computePaceScore(liveResult.loggedHours, expectedByNow);
  assert.equal(livePaceScore, snapshotResult.paceScore, "paceScore must match at sprint close");
});

test("QA and co-assignee hours count the same in the snapshot and the live dashboard", async () => {
  const H = 3600;
  const sprintStart = new Date("2026-07-27T00:00:00.000Z");
  const sprintEnd = new Date("2026-08-07T00:00:00.000Z");
  const base = {
    summary: "x",
    sprint_id: "sprint-1",
    status: "Done",
    status_category: "done",
    is_blocked: false,
    epic_id: "e",
    time_spent_seconds: 0,
    resolved_at: null,
    updated_at: "2026-08-05T00:00:00.000Z",
    original_estimate_seconds: 8 * H,
    assignee_person_id: "dev",
    qa_assignee_person_id: null,
    qa_planned_seconds: null,
    co_assignee_person_ids: [],
    co_assignee_planned_seconds: null,
  };
  const tickets = [
    { ...base, id: "t1", jira_key: "T-1", qa_assignee_person_id: "qa", qa_planned_seconds: 4 * H },
    {
      ...base,
      id: "t2",
      jira_key: "T-2",
      co_assignee_person_ids: ["qa", "co"],
      co_assignee_planned_seconds: 6 * H,
    },
    // Dev and QA are the same person: one row, counted once.
    { ...base, id: "t3", jira_key: "T-3", qa_assignee_person_id: "dev", qa_planned_seconds: 2 * H },
  ];
  const log = (ticket_id, author_person_id, h) => ({
    ticket_id,
    author_person_id,
    seconds: h * H,
    started_at: new Date("2026-08-04T09:00:00.000Z"),
  });
  const worklogs = [
    log("t1", "qa", 3),
    log("t1", "dev", 5),
    log("t2", "qa", 2),
    log("t2", "co", 1),
    log("t3", "dev", 4),
  ];
  const split = withRoleWork({ open: [], done: tickets, worklogs });
  const snapshot = (personId) =>
    computeForPerson({
      personId,
      tickets,
      worklogs,
      allWorklogsForTickets: worklogs,
      roleWork: {
        tickets: split.done,
        worklogs: split.worklogs,
        allWorklogs: split.worklogs,
      },
      comments: [],
      commentsInWindow: [],
      ticketMetaById: new Map(),
      sprintStart,
      windowStart: sprintStart,
      sprintEnd,
      nameBySprintId: new Map([["sprint-1", "S"]]),
    });
  const pick = (r) => [r.allocatedHours, r.loggedHours, r.qaAllocatedHours, r.qaLoggedHours];
  assert.deepEqual(pick(snapshot("qa")), [3, 2, 4, 3]);
  assert.deepEqual(pick(snapshot("co")), [3, 1, 0, 0]);
  assert.deepEqual(pick(snapshot("dev")), [26, 9, 0, 0]);
  assert.equal(snapshot("qa").paceScore, Math.round((5 / 70) * 100));
  assert.equal(snapshot("co").sprintName, "S");

  const engData = await loadEngData();
  if (!engData) return;
  const sprints = [{ id: "sprint-1", start_date: sprintStart.toISOString() }];
  for (const person of ["qa", "co", "dev"]) {
    const live = engData.computeSprintHours(
      [],
      split.done,
      sprints,
      split.worklogs,
      [],
      person,
      new Set(["sprint-1"]),
    );
    const s = snapshot(person);
    assert.equal(live.allocatedHours, s.allocatedHours + s.qaAllocatedHours, `${person} allocated`);
    assert.equal(live.loggedHours, s.loggedHours + s.qaLoggedHours, `${person} logged`);
  }
});

test("Logging counts the whole first day, even before the sprint was started in Jira", async () => {
  const H = 3600;
  const sprintStart = new Date("2026-07-27T15:46:00.000Z"); // 21:16 IST
  const windowStart = istDayStart(sprintStart);
  const sprintEnd = new Date("2026-08-07T00:00:00.000Z");
  const ticket = (id, status, status_category) => ({
    id,
    jira_key: id,
    summary: "x",
    sprint_id: "sprint-1",
    status,
    status_category,
    is_blocked: false,
    epic_id: "e",
    original_estimate_seconds: 4 * H,
    remaining_estimate_seconds: 2 * H,
    time_spent_seconds: 2 * H,
    resolved_at: null,
    updated_at: "2026-08-05T00:00:00.000Z",
    assignee_person_id: "dev",
    qa_assignee_person_id: null,
    qa_planned_seconds: null,
    co_assignee_person_ids: [],
    co_assignee_planned_seconds: null,
  });
  const open = [ticket("t-open", "In Progress", "indeterminate")];
  const done = [ticket("t-done", "Done", "done"), ticket("t-unlogged", "Done", "done")];
  const worklogs = ["t-open", "t-done"].map((ticket_id) => ({
    ticket_id,
    author_person_id: "dev",
    seconds: 2 * H,
    started_at: new Date("2026-07-27T06:00:00.000Z"), // that morning
  }));
  const split = withRoleWork({ open, done, worklogs });
  const snapshot = computeForPerson({
    personId: "dev",
    tickets: [...open, ...done],
    worklogs,
    allWorklogsForTickets: worklogs,
    roleWork: {
      tickets: [...split.open, ...split.done],
      worklogs: split.worklogs,
      allWorklogs: split.worklogs,
    },
    comments: [],
    commentsInWindow: [],
    ticketMetaById: new Map(),
    sprintStart,
    windowStart,
    sprintEnd,
    nameBySprintId: new Map([["sprint-1", "S"]]),
  });
  // 2 of 3: only t-unlogged is a miss.
  assert.equal(snapshot.loggingScore, 67);

  const engData = await loadEngData();
  if (!engData) return;
  // The live site reads every sprint's start as the start of that day.
  const live = engData.computeSprintHours(
    split.open,
    split.done,
    [{ id: "sprint-1", start_date: windowStart.toISOString() }],
    split.worklogs,
    [],
    "dev",
    new Set(["sprint-1"]),
  );
  assert.equal(live.loggingScore, snapshot.loggingScore);
});
