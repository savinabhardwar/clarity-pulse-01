-- Sprint history judged each BOARD's hours against a full sprint (~70h) and
-- then averaged the boards, so anyone working across several boards read far
-- too low (found live: 46h logged in a sprint showed as 2% pace). It also
-- grouped by exact start day, splitting one org sprint whose boards were
-- started on different days, and counted a sprint twice when Jira re-reported
-- its start time without milliseconds after it had been snapshotted.
--
-- Now: one row per person per sprint period (the IST week the sprint started
-- in), hours added up across boards, pace measured once. Views only -- the
-- per-board rows are left as they were saved.

-- What the person was expected to log in this sprint: 7h per workday minus
-- their leave. Stored because planning_availability is purged once a sprint
-- is snapshotted, so it can't be recomputed later.
alter table person_sprint_summaries
  add column if not exists expected_hours numeric;

-- Backfill. Leave for older sprints is already purged, but it's baked into
-- the saved pace: expected = logged / pace. Read it from each person's row
-- with the most logged hours (the least rounding error). If the rounding
-- range includes plain 7h/workday minus any leave still on record, that's
-- used; otherwise the nearest half day. A saved 100% on fewer hours than a full
-- sprint also means leave: they were expected to log no more than they did.
with rows as (
  select
    s.id, s.person_id, s.logged_hours, s.pace_score,
    date_trunc('week', s.sprint_start at time zone 'Asia/Kolkata') as period,
    7.0 * workdays_between(
      (s.sprint_start at time zone 'UTC')::date - 1,
      (s.sprint_end at time zone 'UTC')::date
    ) as flat,
    coalesce((
      select sum(least(7, d.hours)) from (
        select sum(pa.hours) as hours
        from planning_availability pa,
          generate_series(
            greatest(pa.from_date, (s.sprint_start at time zone 'UTC')::date),
            least(pa.to_date, (s.sprint_end at time zone 'UTC')::date),
            interval '1 day'
          ) g
        where pa.person_id = s.person_id and extract(dow from g) not in (0, 6)
        group by g
      ) d
    ), 0) as known_leave
  from person_sprint_summaries s
),
best as (
  select distinct on (person_id, period)
    person_id, period, flat, known_leave,
    100 * logged_hours / pace_score as implied,
    100 * (logged_hours - 0.05) / (pace_score + 0.5) as lo,
    100 * (logged_hours + 0.05) / (pace_score - 0.5) as hi
  from rows
  where pace_score between 1 and 99 and logged_hours > 0
  order by person_id, period, logged_hours desc
),
capped as (
  select person_id, period, max(flat - floor(logged_hours / 3.5) * 3.5) as hours
  from rows
  where pace_score = 100 and logged_hours < (flat - known_leave) * 0.995
  group by person_id, period
),
leave as (
  select person_id, period,
    greatest(
      case
        when b.flat - b.known_leave between b.lo and b.hi then b.known_leave
        else b.flat - round(b.implied / 3.5) * 3.5
      end,
      c.hours,
      0
    ) as hours
  from best b
  full join capped c using (person_id, period)
)
update person_sprint_summaries s
set expected_hours = greatest(r.flat - coalesce(l.hours, r.known_leave), 0)
from rows r
left join leave l on l.person_id = r.person_id and l.period = r.period
where s.id = r.id and s.expected_hours is null;

create or replace view v_person_sprint_summaries with (security_invoker = on) as
with boards as (
  -- Same sprint saved twice: keep the first, taken as the sprint closed and
  -- before its unfinished tickets moved on.
  select distinct on (person_id, date_trunc('second', sprint_start))
    *,
    date_trunc('week', sprint_start at time zone 'Asia/Kolkata')::date as period
  from person_sprint_summaries
  order by person_id, date_trunc('second', sprint_start), computed_at
),
grouped as (
  select
    person_id,
    period,
    min(sprint_start) as sprint_start,
    max(sprint_end) as sprint_end,
    least(100, round(
      100 * sum(logged_hours + coalesce(qa_logged_hours, 0))
      / greatest(max(coalesce(expected_hours, 7.0 * workdays_between(
          (sprint_start at time zone 'UTC')::date - 1,
          (sprint_end at time zone 'UTC')::date
        ))), 1)
    ))::int as pace_score,
    round(avg(estimate_score))::int as estimate_score,
    round(avg(hygiene_score))::int as hygiene_score,
    round(avg(logging_score))::int as logging_score,
    -- Not updating Jira halves the score; across boards it counts in
    -- proportion to how many boards it happened on, as before.
    avg(case when jira_qualifies then 1 else 0.5 end) as jira_factor,
    round(sum(allocated_hours)::numeric, 1) as allocated_hours,
    round(sum(logged_hours)::numeric, 1) as logged_hours,
    round(sum(qa_allocated_hours)::numeric, 1) as qa_allocated_hours,
    round(sum(qa_logged_hours)::numeric, 1) as qa_logged_hours,
    bool_and(jira_qualifies) as jira_qualifies,
    (array_agg(jira_status_tag order by overall_score asc) filter (where not jira_qualifies))[1] as jira_status_tag
  from boards
  group by person_id, period
)
select
  g.person_id,
  g.sprint_start,
  g.sprint_end,
  null::text as sprint_name,
  g.pace_score,
  g.estimate_score,
  g.hygiene_score,
  g.logging_score,
  round(g.jira_factor * (
    select round(avg(v)) from (values (g.pace_score), (g.estimate_score), (g.hygiene_score), (g.logging_score)) t(v)
  ))::int as overall_score,
  g.allocated_hours,
  g.logged_hours,
  g.jira_qualifies,
  g.jira_status_tag,
  coalesce(
    (select jsonb_agg(elem) from boards b, jsonb_array_elements(b.overrun_tickets) elem
     where b.person_id = g.person_id and b.period = g.period),
    '[]'::jsonb
  ) as overrun_tickets,
  coalesce(
    (select jsonb_agg(elem) from boards b, jsonb_array_elements(b.flagged_comments) elem
     where b.person_id = g.person_id and b.period = g.period),
    '[]'::jsonb
  ) as flagged_comments,
  g.qa_allocated_hours,
  g.qa_logged_hours
from grouped g;

-- Team trend: same columns, now built from one row per person, so someone on
-- five boards no longer weighs five times in the averages. group_day is the
-- Monday of the sprint's first week.
create or replace view v_team_sprint_summaries as
with grouped as (
  select
    case
      when t.name = 'Team - Infrastructure' then 'Infrastructure'
      when t.name = 'Team - Telephony' then 'Telephony'
      else 'Development'
    end as team,
    date_trunc('week', v.sprint_start at time zone 'Asia/Kolkata')::date as group_day,
    min(v.sprint_start) as sprint_start,
    max(v.sprint_end) as sprint_end,
    count(distinct v.person_id) as person_count,
    round(sum(v.allocated_hours), 1) as allocated_hours,
    round(sum(v.logged_hours), 1) as logged_hours,
    round(avg(v.pace_score))::int as avg_pace_score,
    round(avg(v.estimate_score))::int as avg_estimate_score,
    round(avg(v.hygiene_score))::int as avg_hygiene_score,
    round(avg(v.overall_score))::int as avg_overall_score
  from v_person_sprint_summaries v
  join people p on p.id = v.person_id
  left join teams t on t.id = p.team_id
  where not p.excluded
  group by 1, 2
),
sized as (
  select g.*, workdays_between(g.sprint_start::date - 1, g.sprint_end::date) as workdays
  from grouped g
)
select
  team,
  sprint_start,
  sprint_end,
  person_count,
  workdays as sprint_workdays,
  round(7.0 * workdays * person_count, 1) as total_productive_hours,
  allocated_hours,
  logged_hours,
  case when person_count = 0 or workdays = 0 then 0
    else round(100 * allocated_hours / (7.0 * workdays * person_count)) end as capacity_used_pct,
  case when person_count = 0 or workdays = 0 then 0
    else round(100 * logged_hours / (7.0 * workdays * person_count)) end as utilisation_pct,
  avg_pace_score,
  avg_estimate_score,
  avg_hygiene_score,
  avg_overall_score,
  group_day
from sized
order by sprint_start desc, team;

create or replace view v_org_sprint_summaries as
select
  group_day,
  min(sprint_start) as sprint_start,
  max(sprint_end) as sprint_end,
  sum(person_count) as person_count,
  max(sprint_workdays) as sprint_workdays,
  round(sum(total_productive_hours), 1) as total_productive_hours,
  round(sum(allocated_hours), 1) as allocated_hours,
  round(sum(logged_hours), 1) as logged_hours,
  case when sum(total_productive_hours) = 0 then 0
    else round(100 * sum(allocated_hours) / sum(total_productive_hours)) end as capacity_used_pct,
  case when sum(total_productive_hours) = 0 then 0
    else round(100 * sum(logged_hours) / sum(total_productive_hours)) end as utilisation_pct
from v_team_sprint_summaries
group by group_day
order by min(sprint_start) desc;
