-- ---------------------------------------------------------------------
-- 1. v_canonical_sprint returned a FINISHED sprint instead of a live one.
-- ---------------------------------------------------------------------
-- 0067 dropped the `current_date between start_date and end_date` filter
-- so a sprint running past its planned end_date (nobody clicked "Complete
-- Sprint" in Jira) wouldn't vanish from the app. That part was right, but
-- it left the row ordering as the only thing deciding which of the ~20
-- tracked sprints is "the current one":
--
--   order by abs(workdays_between(start_date - 1, end_date) - 10) asc,
--            end_date desc
--
-- "closest to a 10-workday sprint" ranks FIRST; recency only breaks ties.
-- On 2026-11-11 that picked "BL Sprint 5" (26 Oct -> 6 Nov, finished five
-- days earlier): the 14 live sprints started Tue 10 Nov and end Fri 20
-- Nov, which is 9 workdays, so they scored 1 -- while BL Sprint 5 ran a
-- textbook Mon->Fri 10 workdays and scored 0. A sprint cycle starting one
-- day late was enough to lose to a sprint that had already ended.
--
-- Downstream this is not a cosmetic mis-label. emp-store.tsx feeds the
-- view's end_date into buildEmployees (emp-engine.ts), where
-- daysRemaining = workdays(today .. sprint end) collapses to 0 once that
-- date is past, so capacityHoursRemaining = 0, remainingCapacity =
-- -remainingWorkHours, and spillage = max(0, -remainingCapacity) = every
-- person's ENTIRE remaining workload. The People page read "0 workdays
-- left" with Remaining and Spillage showing the same number for everyone.
--
-- Fix: rank sprints whose window still includes today ahead of expired
-- ones, keeping the 10-workday heuristic as a tiebreaker WITHIN each
-- group rather than above it. When no tracked sprint is live (0067's
-- overrun case) every row scores the same on the new leading key and the
-- old ordering applies unchanged, so that fix is preserved intact.
--
-- ---------------------------------------------------------------------
-- 2. is_tracked leaks sprints whose board has gone quiet.
-- ---------------------------------------------------------------------
-- fetchTrackedSprints (fetch-jira-rest.mjs) deliberately SKIPS a project
-- with no genuinely active sprint this run rather than guessing one, and
-- sync.mjs's is_tracked flip only touches projects present in that run's
-- list -- so a board whose sprint Jira stops reporting as active keeps
-- is_tracked = true indefinitely. On 2026-11-11 six sprints were tracked
-- past their end_date, four of them orphaned in exactly that way:
--
--   BL Sprint 5        (BL)          ended  6 Nov, last seen  9 Nov
--   QIP Sprint 6       (PBX)         ended  6 Nov, last seen  9 Nov
--   TEAM Sprint 15     (TEAM)        ended 13 Aug, last seen 17 Aug
--   TRG Sprint 10      (UM)          ended 14 Aug, last seen 17 Aug
--
-- while the other two were legitimately overrunning -- still open in Jira
-- and re-confirmed by that same morning's sync run:
--
--   TEAMSANK Sprint 11 (TEAMSANKYA)  ended 28 Aug, last seen TODAY
--   Team Sprint 44     (TT)          ended  6 Nov, last seen TODAY
--
-- The app's useTrackedSprintIds reads is_tracked straight off `sprints`
-- and uses it to decide which tickets count as "this sprint", so those
-- four dormant boards' August/October tickets were still counted as
-- current sprint work -- inflating remainingWorkHours, and with it
-- spillage, on top of the bug above.
--
-- This deliberately does NOT clear is_tracked. Untracking a sprint makes
-- its tickets eligible for purge-closed-sprint-tickets.mjs, which is
-- exactly how TEAMSANKYA's board once got emptied of 17 still-live
-- tickets (see that script's comment). The two groups above are
-- indistinguishable by end_date alone, and one transient Jira/JQL failure
-- would make a live board look orphaned -- at which point the mistake is
-- a deletion, not a display glitch. v_tracked_sprints leaves the flag
-- untouched and filters at read time instead: a tracked sprint counts as
-- current while its window still includes today, OR while the most recent
-- sync run re-confirmed it as its board's active sprint.
--
-- sprints.updated_at is a reliable "last seen active" signal: the sync
-- upserts every tracked sprint with one shared timestamp per run, and the
-- only other write to the table (sync.mjs's `update sprints set
-- is_tracked = false`) doesn't touch updated_at. The 1 hour slack absorbs
-- any future change that staggers those upserts. If a run dies before the
-- sprint upsert, max(updated_at) simply stays old, nothing qualifies as
-- stale, and the view degrades to exactly today's behaviour. A tracked
-- sprint with no end_date can't be proven stale, so it's kept.
create or replace view v_tracked_sprints as
with last_run as (
  select max(s.updated_at) as at from sprints s where s.is_tracked
)
select s.*
from sprints s, last_run
where s.is_tracked
  and (
    s.end_date is null
    or s.end_date::date >= current_date
    or s.updated_at >= last_run.at - interval '1 hour'
  );

-- Column list is unchanged from 0067 (sprints.* + total_workdays) and
-- `sprints` has gained no columns since, so this replaces in place
-- without disturbing the dependent v_exec_capacity -> v_exec_capacity_org
-- chain that 0067 had to drop and rebuild.
create or replace view v_canonical_sprint as
select
  s.*,
  workdays_between(s.start_date::date - 1, s.end_date::date) as total_workdays
from v_tracked_sprints s
where s.start_date is not null
  and s.end_date is not null
order by
  (s.end_date::date >= current_date) desc,
  abs(workdays_between(s.start_date::date - 1, s.end_date::date) - 10) asc,
  s.end_date desc,
  -- The whole org now rolls over on the same day, so the 14 live sprints
  -- share an end_date down to the second and the three keys above leave a
  -- 5-way tie. Their start/end dates are identical, so any of them gives
  -- the right window -- but `name` is shown on the dashboard header
  -- (routes/index.tsx), and an unordered tie would let that label flip
  -- between page loads. Break it deterministically.
  s.name asc,
  s.id asc
limit 1;
