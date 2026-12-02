-- ---------------------------------------------------------------------
-- Repoint every remaining is_tracked consumer at v_tracked_sprints.
-- ---------------------------------------------------------------------
-- 0077 added v_tracked_sprints (a tracked sprint counts while its window
-- includes today OR the latest sync run re-confirmed it as its board's
-- active sprint) and moved v_canonical_sprint + the app's
-- useTrackedSprintIds onto it. These views/functions still joined
-- `sprints ... is_tracked` directly, so the Projects page, exec capacity
-- KPIs, standup, hygiene and the person/project detail panels kept
-- counting four dormant boards' August/October tickets as current-sprint
-- work (BL Sprint 5, QIP Sprint 6, TEAM Sprint 15, TRG Sprint 10) while
-- the People page no longer did.
--
-- Mechanical change only: each `sprints s` that is paired with
-- `s.is_tracked` becomes `v_tracked_sprints s` (the view exposes
-- sprints.* so every column reference is unchanged). The one deliberate
-- exceptions are (a) get_person_detail's "most recently started sprint of
-- ANY state" fallback, which has no is_tracked predicate, and (b)
-- get_project_detail's 'delivered' cutoff, which uses the board's tracked
-- sprint start as an ANCHOR (not a scope filter) and falls back to
-- -infinity: repointed at v_tracked_sprints, a dormant board loses its
-- anchor and its whole delivery history floods the list. Both stay on the
-- base table. Column lists and function signatures are unchanged, so
-- `create or replace` keeps grants and the dependent views
-- (v_exec_capacity_org, v_org_metrics) in place.
--
-- Definitions below were generated from the LIVE database, not from the
-- earlier migration files, so any out-of-band drift is carried over.

create or replace view v_exec_capacity as
 WITH team_bucket AS (
         SELECT p.id AS person_id,
                CASE
                    WHEN (t.name = 'Team - Infrastructure'::text) THEN 'Infrastructure'::text
                    WHEN (t.name = 'Team - Telephony'::text) THEN 'Telephony'::text
                    ELSE 'Development'::text
                END AS team
           FROM (people p
             LEFT JOIN teams t ON ((t.id = p.team_id)))
          WHERE (p.active AND (NOT p.excluded))
        ), canonical AS (
         SELECT v_canonical_sprint.total_workdays
           FROM v_canonical_sprint
         LIMIT 1
        ), headcount AS (
         SELECT team_bucket.team,
            count(*) AS person_count
           FROM team_bucket
          GROUP BY team_bucket.team
        ), allocated AS (
         SELECT tb.team,
            round(((sum(COALESCE(tk.original_estimate_seconds, tk.time_spent_seconds)))::numeric / 3600.0), 1) AS allocated_hours
           FROM ((tickets tk
             JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked)))
             JOIN team_bucket tb ON ((tb.person_id = tk.assignee_person_id)))
          GROUP BY tb.team
        ), spillage AS (
         SELECT tb.team,
            round(COALESCE(sum(GREATEST((((tk.remaining_estimate_seconds)::numeric / 3600.0) -
                CASE
                    WHEN (workdays_between((s.start_date)::date, CURRENT_DATE) = 0) THEN (0)::numeric
                    ELSE ((((tk.time_spent_seconds)::numeric / 3600.0) / (workdays_between((s.start_date)::date, CURRENT_DATE))::numeric) * (workdays_between(CURRENT_DATE, (s.end_date)::date))::numeric)
                END), (0)::numeric)) FILTER (WHERE (tk.status_category <> 'done'::text)), (0)::numeric), 1) AS spillage_hours
           FROM ((tickets tk
             JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked AND (s.start_date IS NOT NULL) AND (s.end_date IS NOT NULL))))
             JOIN team_bucket tb ON ((tb.person_id = tk.assignee_person_id)))
          GROUP BY tb.team
        )
 SELECT h.team,
    h.person_count,
    ( SELECT canonical.total_workdays
           FROM canonical) AS sprint_workdays,
    round(((7.0 * (( SELECT canonical.total_workdays
           FROM canonical))::numeric) * (h.person_count)::numeric), 1) AS total_productive_hours,
    COALESCE(a.allocated_hours, (0)::numeric) AS allocated_hours,
    round((((7.0 * (( SELECT canonical.total_workdays
           FROM canonical))::numeric) * (h.person_count)::numeric) - COALESCE(a.allocated_hours, (0)::numeric)), 1) AS unallocated_hours,
        CASE
            WHEN ((h.person_count = 0) OR (( SELECT canonical.total_workdays
               FROM canonical) = 0)) THEN (0)::numeric
            ELSE round((((100)::numeric * COALESCE(a.allocated_hours, (0)::numeric)) / ((7.0 * (( SELECT canonical.total_workdays
               FROM canonical))::numeric) * (h.person_count)::numeric)))
        END AS capacity_used_pct,
    COALESCE(sp.spillage_hours, (0)::numeric) AS spillage_hours
   FROM ((headcount h
     LEFT JOIN allocated a ON ((a.team = h.team)))
     LEFT JOIN spillage sp ON ((sp.team = h.team)));

create or replace view v_project_activity as
 SELECT id AS project_id,
    GREATEST(( SELECT max(w.started_at) AS max
           FROM ((worklogs w
             JOIN tickets tk ON ((tk.id = w.ticket_id)))
             JOIN epics e ON ((e.id = tk.epic_id)))
          WHERE (e.project_id = proj.id)), ( SELECT max(c.created_at) AS max
           FROM ((ticket_comments c
             JOIN tickets tk ON ((tk.id = c.ticket_id)))
             JOIN epics e ON ((e.id = tk.epic_id)))
          WHERE (e.project_id = proj.id))) AS last_activity_at,
    (EXISTS ( SELECT 1
           FROM ((tickets tk
             JOIN epics e ON ((e.id = tk.epic_id)))
             JOIN v_tracked_sprints s ON ((s.id = tk.sprint_id)))
          WHERE ((e.project_id = proj.id) AND s.is_tracked))) AS active_this_sprint
   FROM projects proj;

create or replace view v_projects_overview as
 SELECT proj.id,
    proj.slug,
    proj.name,
    proj.color,
    proj.purpose,
    proj.health,
    proj.progress,
    proj.sprint_goal,
    owner.name AS owner_name,
    proj.is_current,
    proj.source,
    COALESCE(space.project_space, 'development'::text) AS project_space,
    ps.summary_text,
    agg.started_at,
    COALESCE(inv_wl.hours_invested, (0)::numeric) AS hours_invested,
    COALESCE(sprint_hrs.hours_this_sprint, (0)::numeric) AS hours_this_sprint,
    COALESCE(agg.open_tickets, (0)::bigint) AS open_tickets,
    COALESCE(agg.closed_tickets, (0)::bigint) AS closed_tickets,
    COALESCE(agg.blocked_tickets, (0)::bigint) AS blocked_tickets,
    COALESCE(remaining.remaining_estimate_hours, (0)::numeric) AS remaining_estimate_hours,
    COALESCE(contrib.contributor_count, (0)::bigint) AS contributor_count,
    COALESCE(spill.spillage_hours, (0)::numeric) AS spillage_hours
   FROM (((((((((projects proj
     LEFT JOIN people owner ON ((owner.id = proj.owner_person_id)))
     LEFT JOIN project_summaries ps ON ((ps.project_id = proj.id)))
     LEFT JOIN LATERAL ( SELECT min(LEAST(e.created_at, tk.created_at)) AS started_at,
            count(*) FILTER (WHERE (tk.status_category <> 'done'::text)) AS open_tickets,
            count(*) FILTER (WHERE (tk.status_category = 'done'::text)) AS closed_tickets,
            count(*) FILTER (WHERE (tk.is_blocked AND (tk.status_category <> 'done'::text))) AS blocked_tickets
           FROM (tickets tk
             JOIN epics e ON ((e.id = tk.epic_id)))
          WHERE (e.project_id = proj.id)) agg ON (true))
     LEFT JOIN LATERAL ( SELECT round(((GREATEST(sum(GREATEST((COALESCE(tk.original_estimate_seconds, 0) - COALESCE(tk.time_spent_seconds, 0)), 0)) FILTER (WHERE (tk.status_category <> 'done'::text)), (0)::bigint))::numeric / 3600.0), 1) AS remaining_estimate_hours
           FROM ((tickets tk
             JOIN epics e ON ((e.id = tk.epic_id)))
             JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked)))
          WHERE ((e.project_id = proj.id) AND ((tk.original_estimate_seconds IS NULL) OR (tk.original_estimate_seconds <= 144000)))) remaining ON (true))
     LEFT JOIN LATERAL ( SELECT round(((COALESCE(sum(wl.seconds), (0)::bigint))::numeric / 3600.0), 1) AS hours_invested
           FROM (((tickets tk
             JOIN epics e ON ((e.id = tk.epic_id)))
             JOIN worklogs wl ON ((wl.ticket_id = tk.id)))
             JOIN people p ON (((p.id = wl.author_person_id) AND (NOT p.excluded))))
          WHERE (e.project_id = proj.id)) inv_wl ON (true))
     LEFT JOIN LATERAL ( SELECT round(((COALESCE(sum(wl.seconds), (0)::bigint))::numeric / 3600.0), 1) AS hours_this_sprint
           FROM ((((tickets tk
             JOIN epics e ON ((e.id = tk.epic_id)))
             JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked AND (s.start_date IS NOT NULL) AND (s.end_date IS NOT NULL))))
             JOIN worklogs wl ON (((wl.ticket_id = tk.id) AND (wl.started_at >= s.start_date) AND (wl.started_at <= s.end_date))))
             JOIN people p ON (((p.id = wl.author_person_id) AND (NOT p.excluded))))
          WHERE ((e.project_id = proj.id) AND ((tk.original_estimate_seconds IS NULL) OR (tk.original_estimate_seconds <= 144000)))) sprint_hrs ON (true))
     LEFT JOIN LATERAL ( SELECT count(*) AS contributor_count
           FROM project_contributors pc
          WHERE (pc.project_id = proj.id)) contrib ON (true))
     LEFT JOIN LATERAL ( SELECT
                CASE
                    WHEN (count(*) = 0) THEN 'development'::text
                    WHEN (count(*) FILTER (WHERE (jp.jira_key <> 'TI'::text)) = 0) THEN 'infra'::text
                    WHEN (count(*) FILTER (WHERE (jp.jira_key <> 'TT'::text)) = 0) THEN 'telephony'::text
                    ELSE 'development'::text
                END AS project_space
           FROM (project_jira_projects pjp
             JOIN jira_projects jp ON ((jp.id = pjp.jira_project_id)))
          WHERE (pjp.project_id = proj.id)) space ON (true))
     LEFT JOIN LATERAL ( SELECT round(COALESCE(sum(GREATEST((sprint_totals.total_remaining_hours -
                CASE
                    WHEN (sprint_totals.elapsed_workdays = 0) THEN (0)::numeric
                    ELSE ((sprint_totals.total_sprint_logged_hours / (sprint_totals.elapsed_workdays)::numeric) * (sprint_totals.remaining_workdays)::numeric)
                END), (0)::numeric)), (0)::numeric), 1) AS spillage_hours
           FROM ( SELECT s.id AS sprint_id,
                    ((sum(
                        CASE
                            WHEN (tk.status_category <> 'done'::text) THEN GREATEST((COALESCE(tk.original_estimate_seconds, 0) - COALESCE(tk.time_spent_seconds, 0)), 0)
                            ELSE 0
                        END))::numeric / 3600.0) AS total_remaining_hours,
                    (sum(COALESCE(tk_logged.seconds, (0)::bigint)) / 3600.0) AS total_sprint_logged_hours,
                    workdays_between((s.start_date)::date, CURRENT_DATE) AS elapsed_workdays,
                    workdays_between(CURRENT_DATE, (s.end_date)::date) AS remaining_workdays
                   FROM (((tickets tk
                     JOIN epics e ON ((e.id = tk.epic_id)))
                     JOIN v_tracked_sprints s ON ((s.id = tk.sprint_id)))
                     LEFT JOIN LATERAL ( SELECT sum(wl.seconds) AS seconds
                           FROM (worklogs wl
                             JOIN people p ON (((p.id = wl.author_person_id) AND (NOT p.excluded))))
                          WHERE ((wl.ticket_id = tk.id) AND (wl.started_at >= s.start_date) AND (wl.started_at <= s.end_date))) tk_logged ON (true))
                  WHERE ((e.project_id = proj.id) AND s.is_tracked AND (s.start_date IS NOT NULL) AND (s.end_date IS NOT NULL) AND ((tk.original_estimate_seconds IS NULL) OR (tk.original_estimate_seconds <= 144000)))
                  GROUP BY s.id, s.start_date, s.end_date) sprint_totals) spill ON (true));

create or replace view v_standup_tickets as
 SELECT tk.assignee_person_id AS person_id,
    p.name AS person_name,
    tk.jira_key,
    tk.summary,
    COALESCE(sm.ui_bucket, tk.status) AS status,
    tk.status_category,
    tk.priority,
    tk.is_blocked,
    round(((tk.original_estimate_seconds)::numeric / 3600.0), 1) AS estimate_hours,
    round(((tk.remaining_estimate_seconds)::numeric / 3600.0), 1) AS remaining_hours,
    round(((COALESCE(( SELECT sum(w.seconds) AS sum
           FROM worklogs w
          WHERE ((w.ticket_id = tk.id) AND (w.author_person_id = tk.assignee_person_id) AND (((w.started_at AT TIME ZONE 'Asia/Kolkata'::text))::date = last_business_day(((now() AT TIME ZONE 'Asia/Kolkata'::text))::date, tk.assignee_person_id)))), (0)::bigint))::numeric / 3600.0), 1) AS logged_yesterday_hours,
    true AS is_assignee,
    ((tk.status_category = 'done'::text) AND (((tk.updated_at AT TIME ZONE 'Asia/Kolkata'::text))::date = last_business_day(((now() AT TIME ZONE 'Asia/Kolkata'::text))::date, tk.assignee_person_id))) AS finished_yesterday,
    tk.updated_at,
    COALESCE(proj.name, jp.name) AS project_name
   FROM ((((((tickets tk
     JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked)))
     JOIN people p ON ((p.id = tk.assignee_person_id)))
     LEFT JOIN status_mapping sm ON ((sm.jira_status = tk.status)))
     LEFT JOIN epics e ON ((e.id = tk.epic_id)))
     LEFT JOIN projects proj ON ((proj.id = e.project_id)))
     LEFT JOIN jira_projects jp ON ((jp.id = tk.jira_project_id)))
  WHERE ((tk.assignee_person_id IS NOT NULL) AND (tk.status_category = ANY (ARRAY['new'::text, 'indeterminate'::text, 'done'::text])))
UNION ALL
 SELECT w.author_person_id AS person_id,
    p.name AS person_name,
    tk.jira_key,
    tk.summary,
    COALESCE(sm.ui_bucket, tk.status) AS status,
    tk.status_category,
    tk.priority,
    tk.is_blocked,
    round(((tk.original_estimate_seconds)::numeric / 3600.0), 1) AS estimate_hours,
    round(((tk.remaining_estimate_seconds)::numeric / 3600.0), 1) AS remaining_hours,
    round(((sum(w.seconds))::numeric / 3600.0), 1) AS logged_yesterday_hours,
    false AS is_assignee,
    false AS finished_yesterday,
    tk.updated_at,
    COALESCE(proj.name, jp.name) AS project_name
   FROM (((((((worklogs w
     JOIN tickets tk ON ((tk.id = w.ticket_id)))
     JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked)))
     JOIN people p ON ((p.id = w.author_person_id)))
     LEFT JOIN status_mapping sm ON ((sm.jira_status = tk.status)))
     LEFT JOIN epics e ON ((e.id = tk.epic_id)))
     LEFT JOIN projects proj ON ((proj.id = e.project_id)))
     LEFT JOIN jira_projects jp ON ((jp.id = tk.jira_project_id)))
  WHERE ((w.author_person_id IS NOT NULL) AND (w.author_person_id IS DISTINCT FROM tk.assignee_person_id) AND (((w.started_at AT TIME ZONE 'Asia/Kolkata'::text))::date = last_business_day(((now() AT TIME ZONE 'Asia/Kolkata'::text))::date, w.author_person_id)) AND (tk.status_category = ANY (ARRAY['new'::text, 'indeterminate'::text, 'done'::text])))
  GROUP BY w.author_person_id, p.name, tk.jira_key, tk.summary, sm.ui_bucket, tk.status, tk.status_category, tk.priority, tk.is_blocked, tk.original_estimate_seconds, tk.remaining_estimate_seconds, tk.updated_at, proj.name, jp.name;

create or replace view v_ticket_hygiene as
 SELECT tk.id AS ticket_id,
    tk.jira_key,
    tk.summary,
    COALESCE(sm.ui_bucket, tk.status) AS status,
    tk.status_category,
    tk.updated_at,
    proj.id AS project_id,
    proj.slug AS project_slug,
    proj.name AS project_name,
    assignee.id AS person_id,
    assignee.name AS person_name,
    s.name AS sprint_name,
    (tk.original_estimate_seconds IS NULL) AS missing_estimate,
    (tk.epic_id IS NULL) AS missing_epic,
    (NOT (EXISTS ( SELECT 1
           FROM ticket_comments c
          WHERE (c.ticket_id = tk.id)))) AS missing_comments,
    (NOT (EXISTS ( SELECT 1
           FROM worklogs w
          WHERE (w.ticket_id = tk.id)))) AS missing_worklog
   FROM (((((tickets tk
     JOIN v_tracked_sprints s ON (((s.id = tk.sprint_id) AND s.is_tracked)))
     LEFT JOIN status_mapping sm ON ((sm.jira_status = tk.status)))
     LEFT JOIN epics e ON ((e.id = tk.epic_id)))
     LEFT JOIN projects proj ON ((proj.id = e.project_id)))
     LEFT JOIN people assignee ON ((assignee.id = tk.assignee_person_id)))
  WHERE ((tk.original_estimate_seconds IS NULL) OR (tk.epic_id IS NULL) OR (NOT (EXISTS ( SELECT 1
           FROM ticket_comments c
          WHERE (c.ticket_id = tk.id)))) OR (NOT (EXISTS ( SELECT 1
           FROM worklogs w
          WHERE (w.ticket_id = tk.id)))));

CREATE OR REPLACE FUNCTION public.get_person_detail(p_person_id uuid, p_sprint_start timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  select jsonb_build_object(
    'id', p.id,
    'name', p.name,
    'role', p.role,
    'team', t.name,
    'teamGuessed', p.team_guessed,
    'metrics', to_jsonb(pm) - 'person_id',
    'allocations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'projectId', proj.slug, 'projectName', proj.name, 'color', proj.color,
        'pct', pc.pct, 'hours', pc.hours
      ) order by pc.pct desc)
      from project_contributors pc join projects proj on proj.id = pc.project_id
      where pc.person_id = p.id
    ), '[]'::jsonb),
    'current', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'projectId', proj.slug, 'projectName', proj.name,
        'priority', tk.priority, 'estimate', round(tk.original_estimate_seconds / 3600.0, 1),
        'remaining', round(tk.remaining_estimate_seconds / 3600.0, 1),
        'qaHours', round(tk.qa_planned_seconds / 3600.0, 1),
        'qaAssignee', (select qp.name from people qp where qp.id = tk.qa_assignee_person_id),
        'qaLogged', case
          when tk.qa_assignee_person_id is not null
           and tk.qa_assignee_person_id is distinct from tk.assignee_person_id
          then round(coalesce((
            select sum(w.seconds) from worklogs w
            where w.ticket_id = tk.id
              and w.author_person_id = tk.qa_assignee_person_id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
          ), 0) / 3600.0, 1)
        end,
        'isAssignee', tk.assignee_person_id = p.id,
        'logged', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and w.author_person_id = p.id
            and (p_sprint_start is null or w.started_at >= p_sprint_start)
        ), 0) / 3600.0, 1),
        'totalLogged', round(coalesce((
          select sum(w.seconds) from worklogs w where w.ticket_id = tk.id
        ), 0) / 3600.0, 1),
        'loggedYesterday', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and (w.started_at at time zone 'Asia/Kolkata')::date = last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
        ), 0) / 3600.0, 1),
        'updated', tk.updated_at,
        'hasWorklog', exists(select 1 from worklogs w where w.ticket_id = tk.id),
        'hasComment', exists(select 1 from ticket_comments tc where tc.ticket_id = tk.id),
        'hasEpic', tk.epic_id is not null,
        'lastTouchedAt', greatest(
          (select max(w.started_at) from worklogs w where w.ticket_id = tk.id),
          (select max(tc.created_at) from ticket_comments tc where tc.ticket_id = tk.id)
        )
      ) order by tk.updated_at desc)
      from tickets tk
      join v_tracked_sprints s on s.id = tk.sprint_id and s.is_tracked
      left join status_mapping sm on sm.jira_status = tk.status
      left join epics e on e.id = tk.epic_id
      left join projects proj on proj.id = e.project_id
      where tk.status_category = 'indeterminate'
        and (
          tk.assignee_person_id = p.id
          or exists (
            select 1 from worklogs w
            where w.ticket_id = tk.id and w.author_person_id = p.id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
              and (w.started_at at time zone 'Asia/Kolkata')::date >= last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
          )
        )
    ), '[]'::jsonb),
    'upcoming', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'projectId', proj.slug, 'projectName', proj.name,
        'priority', tk.priority, 'estimate', round(tk.original_estimate_seconds / 3600.0, 1),
        'remaining', round(tk.remaining_estimate_seconds / 3600.0, 1),
        'qaHours', round(tk.qa_planned_seconds / 3600.0, 1),
        'qaAssignee', (select qp.name from people qp where qp.id = tk.qa_assignee_person_id),
        'qaLogged', case
          when tk.qa_assignee_person_id is not null
           and tk.qa_assignee_person_id is distinct from tk.assignee_person_id
          then round(coalesce((
            select sum(w.seconds) from worklogs w
            where w.ticket_id = tk.id
              and w.author_person_id = tk.qa_assignee_person_id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
          ), 0) / 3600.0, 1)
        end,
        'isAssignee', tk.assignee_person_id = p.id,
        'logged', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and w.author_person_id = p.id
            and (p_sprint_start is null or w.started_at >= p_sprint_start)
        ), 0) / 3600.0, 1),
        'totalLogged', round(coalesce((
          select sum(w.seconds) from worklogs w where w.ticket_id = tk.id
        ), 0) / 3600.0, 1),
        'loggedYesterday', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and (w.started_at at time zone 'Asia/Kolkata')::date = last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
        ), 0) / 3600.0, 1),
        'updated', tk.updated_at,
        'hasWorklog', exists(select 1 from worklogs w where w.ticket_id = tk.id),
        'hasComment', exists(select 1 from ticket_comments tc where tc.ticket_id = tk.id),
        'hasEpic', tk.epic_id is not null
      ))
      from tickets tk
      join v_tracked_sprints s on s.id = tk.sprint_id and s.is_tracked
      left join status_mapping sm on sm.jira_status = tk.status
      left join epics e on e.id = tk.epic_id
      left join projects proj on proj.id = e.project_id
      where tk.status_category = 'new'
        and (
          tk.assignee_person_id = p.id
          or exists (
            select 1 from worklogs w
            where w.ticket_id = tk.id and w.author_person_id = p.id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
              and (w.started_at at time zone 'Asia/Kolkata')::date >= last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
          )
        )
    ), '[]'::jsonb),
    'completedThisSprint', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'projectId', proj.slug, 'projectName', coalesce(proj.name, jp.name),
        'priority', tk.priority, 'estimate', round(tk.original_estimate_seconds / 3600.0, 1),
        'remaining', round(tk.remaining_estimate_seconds / 3600.0, 1),
        'qaHours', round(tk.qa_planned_seconds / 3600.0, 1),
        'qaAssignee', (select qp.name from people qp where qp.id = tk.qa_assignee_person_id),
        'qaLogged', case
          when tk.qa_assignee_person_id is not null
           and tk.qa_assignee_person_id is distinct from tk.assignee_person_id
          then round(coalesce((
            select sum(w.seconds) from worklogs w
            where w.ticket_id = tk.id
              and w.author_person_id = tk.qa_assignee_person_id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
          ), 0) / 3600.0, 1)
        end,
        'isAssignee', tk.assignee_person_id = p.id,
        'logged', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and w.author_person_id = p.id
            and (p_sprint_start is null or w.started_at >= p_sprint_start)
        ), 0) / 3600.0, 1),
        'totalLogged', round(coalesce((
          select sum(w.seconds) from worklogs w where w.ticket_id = tk.id
        ), 0) / 3600.0, 1),
        'loggedYesterday', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and (w.started_at at time zone 'Asia/Kolkata')::date = last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
        ), 0) / 3600.0, 1),
        'updated', tk.updated_at,
        'hasWorklog', exists(select 1 from worklogs w where w.ticket_id = tk.id),
        'hasComment', exists(select 1 from ticket_comments tc where tc.ticket_id = tk.id),
        'hasEpic', tk.epic_id is not null
      ))
      from tickets tk
      join v_tracked_sprints s on s.id = tk.sprint_id and s.is_tracked
      left join status_mapping sm on sm.jira_status = tk.status
      left join epics e on e.id = tk.epic_id
      left join projects proj on proj.id = e.project_id
      left join jira_projects jp on jp.id = tk.jira_project_id
      where tk.status_category = 'done'
        and coalesce(tk.status_category_changed_at, tk.resolved_at, s.start_date) >= s.start_date
        and (
          tk.assignee_person_id = p.id
          or exists (
            select 1 from worklogs w
            where w.ticket_id = tk.id and w.author_person_id = p.id
              and (p_sprint_start is null or w.started_at >= p_sprint_start)
              and (w.started_at at time zone 'Asia/Kolkata')::date >= last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
          )
        )
    ), '[]'::jsonb),
    'qa', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'statusCategory', tk.status_category,
        'projectId', proj.slug, 'projectName', coalesce(proj.name, jp.name),
        'priority', tk.priority,
        'estimate', round(tk.qa_planned_seconds / 3600.0, 1),
        'devAssignee', dev.name,
        'isAssignee', false,
        'logged', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and w.author_person_id = p.id
            and (p_sprint_start is null or w.started_at >= p_sprint_start)
        ), 0) / 3600.0, 1),
        'loggedYesterday', round(coalesce((
          select sum(w.seconds) from worklogs w
          where w.ticket_id = tk.id
            and w.author_person_id = p.id
            and (w.started_at at time zone 'Asia/Kolkata')::date = last_business_day((now() at time zone 'Asia/Kolkata')::date, p.id)
        ), 0) / 3600.0, 1),
        'updated', tk.updated_at
      ) order by tk.updated_at desc)
      from tickets tk
      join v_tracked_sprints s on s.id = tk.sprint_id and s.is_tracked
      left join status_mapping sm on sm.jira_status = tk.status
      left join epics e on e.id = tk.epic_id
      left join projects proj on proj.id = e.project_id
      left join jira_projects jp on jp.id = tk.jira_project_id
      left join people dev on dev.id = tk.assignee_person_id
      where tk.qa_assignee_person_id = p.id
        and tk.status_category in ('new', 'indeterminate', 'done')
    ), '[]'::jsonb),
    'completed', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', jira_key, 'title', summary, 'projectId', project_slug, 'projectName', project_name,
        'estimate', null,
        'logged', round(spent_seconds / 3600.0, 1), 'updated', resolution_date
      ))
      from (
        select rth.*, proj.slug as project_slug, coalesce(proj.name, jp2.name) as project_name
        from resolved_ticket_history rth
        left join epics e on e.jira_key = rth.parent_epic_key
        left join projects proj on proj.id = e.project_id
        left join jira_projects jp2 on jp2.jira_key = split_part(rth.jira_key, '-', 1)
        where rth.assignee_person_id = p.id
          and rth.resolution_date >= coalesce(
            -- 1. This board's currently tracked sprint, if one exists.
            (select max(s.start_date) from v_tracked_sprints s
             join jira_projects jp on jp.id = s.jira_project_id
             where jp.jira_key = split_part(rth.jira_key, '-', 1)
               and s.is_tracked),
            -- 2. Otherwise, this board's most recently started sprint of
            --    ANY state -- covers the normal "between sprints" gap
            --    (last one ended, next one not yet tracked) without
            --    reopening completions from sprints before that.
            (select max(s.start_date) from sprints s
             join jira_projects jp on jp.id = s.jira_project_id
             where jp.jira_key = split_part(rth.jira_key, '-', 1)),
            -- 3. Only a board with NO sprint rows at all (genuinely
            --    outside sync coverage) falls all the way back to no cutoff.
            '-infinity'::timestamptz
          )
        order by rth.resolution_date desc limit 10
      ) recent
    ), '[]'::jsonb),
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object('ticket', jira_key, 'text', body_excerpt, 'when', created_at))
      from (
        select tc.body_excerpt, tc.created_at, tk.jira_key
        from ticket_comments tc join tickets tk on tk.id = tc.ticket_id
        where tc.author_person_id = p.id
        order by tc.created_at desc limit 10
      ) recent
    ), '[]'::jsonb)
  )
  from people p
  left join teams t on t.id = p.team_id
  left join person_metrics pm on pm.person_id = p.id
  where p.id = p_person_id;
$function$;

CREATE OR REPLACE FUNCTION public.get_project_detail(p_slug text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  select jsonb_build_object(
    'id', proj.slug,
    'name', proj.name,
    'color', proj.color,
    'purpose', proj.purpose,
    'health', proj.health,
    'progress', proj.progress,
    'sprintGoal', (
      select s.goal from v_tracked_sprints s
      where s.is_tracked
        and s.jira_project_id in (select distinct e.jira_project_id from epics e where e.project_id = proj.id)
      order by s.start_date desc
      limit 1
    ),
    'currentSprintTickets', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'assignee', ap.name, 'estimate', round(tk.original_estimate_seconds / 3600.0, 1)
      ) order by tk.status_category, tk.jira_key)
      from tickets tk
      join epics e on e.id = tk.epic_id
      left join status_mapping sm on sm.jira_status = tk.status
      left join people ap on ap.id = tk.assignee_person_id
      where e.project_id = proj.id
        and tk.sprint_id in (
          select s.id from v_tracked_sprints s
          where s.is_tracked
            and s.jira_project_id in (select distinct e2.jira_project_id from epics e2 where e2.project_id = proj.id)
        )
    ), '[]'::jsonb),
    'summary', ps.summary_text,
    'initiatives', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', pu.name, 'summary', pu.summary, 'progress', pu.progress,
        'issues', (
          select coalesce(jsonb_agg(jsonb_build_object(
            'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
            'assignee', ap.name, 'estimate', round(tk.original_estimate_seconds / 3600.0, 1)
          )), '[]'::jsonb)
          from project_update_tickets put
          join tickets tk on tk.id = put.ticket_id
          left join status_mapping sm on sm.jira_status = tk.status
          left join people ap on ap.id = tk.assignee_person_id
          where put.project_update_id = pu.id
        )
      ) order by pu.name)
      from project_updates pu where pu.project_id = proj.id
    ), '[]'::jsonb),
    'delivered', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', pf.name, 'description', pf.description, 'date', pf.completion_date,
        'hours', pf.hours,
        'tickets', (
          select coalesce(jsonb_agg(tk.jira_key), '[]'::jsonb)
          from project_feature_tickets pft join tickets tk on tk.id = pft.ticket_id
          where pft.project_feature_id = pf.id
        )
      ) order by pf.completion_date desc nulls last)
      from project_features pf
      where pf.project_id = proj.id
        and pf.completion_date >= coalesce(
          -- Deliberately the base table, see 0078: this is an anchor, not a scope filter.
          (select max(s.start_date) from sprints s
           where s.jira_project_id in (select distinct e.jira_project_id from epics e where e.project_id = proj.id)
             and s.is_tracked),
          '-infinity'::timestamptz
        )
    ), '[]'::jsonb),
    'risks', jsonb_build_object(
      'blockers', coalesce((
        select jsonb_agg(jsonb_build_object(
          'ticket', tk.jira_key, 'title', tk.summary, 'since', tk.updated_at,
          'owner', ap.name, 'priority', tk.priority
        ))
        from tickets tk
        join epics e on e.id = tk.epic_id
        left join people ap on ap.id = tk.assignee_person_id
        where e.project_id = proj.id and tk.is_blocked and tk.status_category != 'done'
      ), '[]'::jsonb),
      'missingEstimates', (
        select count(*) from tickets tk join epics e on e.id = tk.epic_id
        where e.project_id = proj.id and tk.original_estimate_seconds is null and tk.status_category != 'done'
      )
    ),
    'activity', coalesce((
      select jsonb_agg(jsonb_build_object('when', occurred_at, 'text', text, 'kind', kind))
      from (
        select occurred_at, text, kind from activity_feed af
        where af.project_id = proj.id
        order by af.occurred_at desc limit 20
      ) recent
    ), '[]'::jsonb)
  )
  from projects proj
  left join project_summaries ps on ps.project_id = proj.id
  where proj.slug = p_slug;
$function$;

