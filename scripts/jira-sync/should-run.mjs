// Guard for the scheduled Jira sync. GitHub's scheduled-workflow queue
// delays this repo's cron by anywhere from ~3h to 14h+ and sometimes
// drops a firing outright (the 1 Dec 2026 run never started), so a single
// daily cron can't be tuned to land near the 01:00 IST target. The
// workflow now fires every 3 hours instead, and this script lets only the
// first firing after the most recent 01:00 IST mark (19:30 UTC) do the
// sync: if a successful sync already finished since that mark, it skips.
//
// Prints run=true|false to $GITHUB_OUTPUT (or stdout locally). Any DB
// error fails open (run=true): an extra incremental sync is harmless,
// a skipped one is what this guard exists to prevent.
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const TARGET_UTC_HOUR = 19;
const TARGET_UTC_MINUTE = 30;

export function lastTargetMark(now = new Date()) {
  const mark = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      TARGET_UTC_HOUR,
      TARGET_UTC_MINUTE,
    ),
  );
  if (mark > now) mark.setUTCDate(mark.getUTCDate() - 1);
  return mark;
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
        `latest 01:00 IST mark: ${lastTargetMark().toISOString()}; run=${run}`,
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
