-- "Logged yesterday" on the People page showed a QA Assignee's hours twice: on
-- their own card and again on the dev's, because `loggedYesterday` in
-- current/upcoming/completedThisSprint sums every author's worklogs (found
-- live: 2h by the QA Assignee on each of CX-485 and CP-266, 2026-12-24).
--
-- Those three sums now skip worklogs by the ticket's QA Assignee unless this
-- person is the QA Assignee. Other authors still count, as before. The function
-- is otherwise identical to 0079's.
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
        'coAssignees', (
          select jsonb_agg(jsonb_build_object(
            'name', cp.name,
            'hours', round(tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0) / 3600.0, 1),
            'logged', round(coalesce((
              select sum(w.seconds) from worklogs w
              where w.ticket_id = tk.id
                and w.author_person_id = cp.id
                and (p_sprint_start is null or w.started_at >= p_sprint_start)
            ), 0) / 3600.0, 1)
          ) order by cp.name)
          from people cp
          where cp.id = any(tk.co_assignee_person_ids)
        ),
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
            and (tk.qa_assignee_person_id is null
              or tk.qa_assignee_person_id = p.id
              or w.author_person_id is distinct from tk.qa_assignee_person_id)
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
        'coAssignees', (
          select jsonb_agg(jsonb_build_object(
            'name', cp.name,
            'hours', round(tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0) / 3600.0, 1),
            'logged', round(coalesce((
              select sum(w.seconds) from worklogs w
              where w.ticket_id = tk.id
                and w.author_person_id = cp.id
                and (p_sprint_start is null or w.started_at >= p_sprint_start)
            ), 0) / 3600.0, 1)
          ) order by cp.name)
          from people cp
          where cp.id = any(tk.co_assignee_person_ids)
        ),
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
            and (tk.qa_assignee_person_id is null
              or tk.qa_assignee_person_id = p.id
              or w.author_person_id is distinct from tk.qa_assignee_person_id)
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
        'coAssignees', (
          select jsonb_agg(jsonb_build_object(
            'name', cp.name,
            'hours', round(tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0) / 3600.0, 1),
            'logged', round(coalesce((
              select sum(w.seconds) from worklogs w
              where w.ticket_id = tk.id
                and w.author_person_id = cp.id
                and (p_sprint_start is null or w.started_at >= p_sprint_start)
            ), 0) / 3600.0, 1)
          ) order by cp.name)
          from people cp
          where cp.id = any(tk.co_assignee_person_ids)
        ),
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
            and (tk.qa_assignee_person_id is null
              or tk.qa_assignee_person_id = p.id
              or w.author_person_id is distinct from tk.qa_assignee_person_id)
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
        'estimate', round((case
          when p.id = any(tk.co_assignee_person_ids)
           and tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0) is not null
          then coalesce(tk.qa_planned_seconds, 0) + tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0)
          else tk.qa_planned_seconds
        end) / 3600.0, 1),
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
    'coAssigned', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tk.jira_key, 'title', tk.summary, 'status', sm.ui_bucket,
        'statusCategory', tk.status_category,
        'projectId', proj.slug, 'projectName', coalesce(proj.name, jp.name),
        'priority', tk.priority,
        'estimate', round(tk.co_assignee_planned_seconds / nullif(cardinality(tk.co_assignee_person_ids), 0) / 3600.0, 1),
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
      where p.id = any(tk.co_assignee_person_ids)
        and tk.assignee_person_id is distinct from p.id
        and tk.qa_assignee_person_id is distinct from p.id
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
