// Jira keeps a sprint "active" until someone presses Complete on the
// board, and a dormant team's board can sit like that for months (Team
// Sankya's "TEAMSANK Sprint 11" ended 28 Aug 2026 and was still active in
// December). Every sync then re-confirmed it as the project's current
// sprint, so v_tracked_sprints kept serving it as live.
//
// A normal rollover runs late by days (the 10-20 Nov sprints stayed
// active until 30 Nov), never by weeks, so an active sprint whose end
// date is more than STALE_AFTER_DAYS behind is treated as abandoned and
// the project is left out of this run's tracked list. That is the same
// "no active sprint" path fetchTrackedSprints already takes: sync.mjs
// leaves the project's is_tracked flag (and so its tickets) alone, the
// sprint's updated_at stops being refreshed, and v_tracked_sprints drops
// it at read time. Nothing is untracked, so nothing becomes purgeable.
export const STALE_AFTER_DAYS = 21;

const DAY_MS = 24 * 60 * 60 * 1000;

export function pickActiveSprint(sprints, now = new Date()) {
  const active = (sprints || []).find((s) => s.state === "active");
  if (!active) return null;
  // No end date set: it can't be proven stale, so keep it.
  if (!active.endDate) return active;
  const end = new Date(active.endDate);
  if (Number.isNaN(end.getTime())) return active;
  return now.getTime() - end.getTime() > STALE_AFTER_DAYS * DAY_MS ? null : active;
}
