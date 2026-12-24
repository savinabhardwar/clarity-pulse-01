-- Extra per-ticket detail for team-pulse-54's People page drawer: PRs, parent,
-- linked tickets, estimate changes and time in the current status. Written by
-- scripts/jira-sync/sync-ticket-details.mjs, which reads Jira directly.
--
-- Its own table, not columns on `tickets`, so the main sync's upsert and the
-- views over `tickets` are untouched. Readable by anyone who can open the
-- dashboards, which have no login: comments holding credentials, addresses or
-- contact details are stored with a null text (scripts/jira-sync/lib/comment-text.mjs).
create table if not exists ticket_details (
  ticket_id uuid primary key references tickets (id) on delete cascade,
  parent jsonb,                                  -- {key, summary, type}
  links jsonb not null default '[]'::jsonb,      -- [{key, summary, status, relation}]
  pr_urls text[] not null default '{}',          -- PR links found in comments
  pr_count integer not null default 0,           -- PRs in Jira's Development field
  pr_state text,                                 -- OPEN / MERGED / DECLINED, same field
  estimate_changes jsonb not null default '[]'::jsonb, -- [{from, to, at, by}] seconds, oldest first
  status_since timestamptz,
  sent_back_count integer not null default 0,    -- Testing/Review -> back to work
  recent_comments jsonb not null default '[]'::jsonb,  -- latest 3, newest first: [{by, at, text}]
  synced_at timestamptz not null default now()
);

alter table ticket_details enable row level security;
drop policy if exists ticket_details_read_all on ticket_details;
create policy ticket_details_read_all on ticket_details for select using (true);
