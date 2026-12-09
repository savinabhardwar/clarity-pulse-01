// Guard for the scheduled Jira sync. GitHub's scheduled-workflow queue
// delays this repo's cron by anywhere from ~3h to 14h+ and sometimes
// drops a firing outright (the 1 Dec 2026 run never started), so a single
// daily cron can't be tuned to land near a fixed target. The
// workflow now fires every 4 hours instead, and this script lets only the
// first firing after the most recent mark (22:00 IST = 16:30 UTC, or
// 06:00 IST = 00:30 UTC) do the sync: if a successful sync already
// finished since that mark, it skips.
//
// Prints run=true|false to $GITHUB_OUTPUT (or stdout locally). Any DB
// error fails open (run=true): an extra incremental sync is harmless,
// a skipped one is what this guard exists to prevent.
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Two sync marks a day, in UTC: 16:30 (22:00 IST, picks up the day's logged
// hours) and 00:30 (06:00 IST, catches hours back-dated the next morning).
const TARGET_MARKS_UTC = [
  { hour: 0, minute: 30 },
  { hour: 16, minute: 30 },
];

export function lastTargetMark(now = new Date()) {
  let best = null;
  for (const { hour, minute } of TARGET_MARKS_UTC) {
    const mark = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute),
    );
    if (mark > now) mark.setUTCDate(mark.getUTCDate() - 1);
    if (!best || mark > best) best = mark;
  }
  return best;
}

export function shouldRun(lastSuccessFinishedAt, now = new Date()) {
  if (!lastSuccessFinishedAt) return true;
  return new Date(lastSuccessFinishedAt) < lastTargetMark(now);
}

async function main() {
  let run = true;
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query(
      `select max(finished_at) as at from sync_runs where status = 'success'`,
    );
    const last = rows[0]?.at ?? null;
    run = shouldRun(last);
    console.log(
      `Last successful sync: ${last ? new Date(last).toISOString() : "none"}; ` +
        `latest sync mark: ${lastTargetMark().toISOString()}; run=${run}`,
    );
  } catch (err) {
    console.warn(`Could not read sync_runs (${err.message}); running anyway.`);
  } finally {
    await pool.end();
  }
  const line = `run=${run}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
