-- Jira Standard has no native multi-assignee support, so a "Co-Assignee"
-- custom field (customfield_10757, multi-user picker) was added instance-
-- wide (Oct 2026), same global-field/shared-screens pattern as QA Assignee
-- (0065_qa_dev_planned_hours.sql). Stored as an array on tickets, same
-- shape as labels, since a ticket can carry more than one co-assignee.
alter table tickets
  add column co_assignee_person_ids uuid[] not null default '{}';

create index idx_tickets_co_assignees on tickets using gin (co_assignee_person_ids);
