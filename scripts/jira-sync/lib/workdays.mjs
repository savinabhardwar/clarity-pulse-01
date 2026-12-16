// Working-day helpers. Weekends must never count as "idle" or as sprint
// elapsed time -- a Monday should never read as "3 days idle" just
// because of the weekend.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Midnight IST on the day a sprint started. Jira stamps the start with the
// moment someone clicked "Start sprint", which can be late in the day (14 Dec
// 2026: 21:16 IST on 11 boards); filtering worklogs on that raw instant dropped
// the whole first day's hours. Use this for "did this happen in the sprint"
// checks only -- elapsed-workday counts read UTC days, so feeding them this
// value would add an extra day to the target.
export function istDayStart(date) {
  const istMs = new Date(date).getTime() + IST_OFFSET_MS;
  return new Date(Math.floor(istMs / DAY_MS) * DAY_MS - IST_OFFSET_MS);
}

export function isWeekend(date) {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}

export function workdaysBetween(fromDate, toDate) {
  if (toDate <= fromDate) return 0;
  let count = 0;
  const cur = new Date(
    Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate()),
  );
  const end = new Date(
    Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate()),
  );
  while (cur < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (!isWeekend(cur)) count++;
  }
  return count;
}

export function workdaysInclusive(fromDate, toDate) {
  return workdaysBetween(new Date(fromDate.getTime() - 86400000), toDate);
}
