export const QA_ROW_SUFFIX = "#qa";
const CO_ROW_SUFFIX = "#co:";

// Splits each ticket into one row per person working on it, so
// computeForPerson -- which knows only one assignee and one estimate per
// ticket -- also counts QA and co-assignee work. A copy of engineering-ethos's
// src/lib/role-work.ts (same rules as team-pulse-54's withQaWork); keep them in
// step.
//
// - QA Assignee: own row with QA Planned Hours and only their own worklogs.
//   "Testing" is when QA is working, so that row reads as In Progress rather
//   than handed off.
// - Each Co-Assignee: own row with an equal share of Co-Assignee Hours and only
//   their own worklogs.
// - Someone holding two roles gets the hours added to one row, so their time is
//   never counted twice. QA hours with no QA Assignee count for the assignee
//   only when the ticket has no dev estimate (a "QA: ..." task).
// - The assignee's row keeps the Original Estimate and stops being burned down
//   by the other people's worklogs.
//
// For hours only: hygiene, logging and estimate checks must keep using the
// original tickets, or people get judged on tickets they don't own.
export function withRoleWork(input) {
  const qaByTicket = new Map();
  const coByTicket = new Map();
  for (const t of [...input.open, ...input.done]) {
    if (t.qa_assignee_person_id && t.qa_assignee_person_id !== t.assignee_person_id) {
      qaByTicket.set(t.id, t.qa_assignee_person_id);
    }
    const co = t.co_assignee_person_ids.filter(
      (id) => id !== t.assignee_person_id && id !== t.qa_assignee_person_id,
    );
    if (co.length > 0) coByTicket.set(t.id, new Set(co));
  }

  const rowIdFor = (w) => {
    const author = w.author_person_id;
    if (author === null) return w.ticket_id;
    if (qaByTicket.get(w.ticket_id) === author) return `${w.ticket_id}${QA_ROW_SUFFIX}`;
    if (coByTicket.get(w.ticket_id)?.has(author)) return `${w.ticket_id}${CO_ROW_SUFFIX}${author}`;
    return w.ticket_id;
  };
  const worklogs = input.worklogs.map((w) => {
    const rowId = rowIdFor(w);
    return rowId === w.ticket_id ? w : { ...w, ticket_id: rowId };
  });
  const rowsWithLogs = new Set(worklogs.map((w) => w.ticket_id));

  const expand = (tickets) =>
    tickets.flatMap((t) => {
      const coIds = t.co_assignee_person_ids;
      const coShare = coIds.length > 0 ? (t.co_assignee_planned_seconds ?? 0) / coIds.length : 0;
      const shareFor = (id) => (id !== null && coIds.includes(id) ? coShare : 0);
      const qaPlanned = t.qa_planned_seconds ?? 0;
      const qaPerson = qaByTicket.get(t.id);
      const rows = [];

      // Hours the assignee carries on top of their own estimate.
      const assigneeOwnsQa =
        qaPerson === undefined &&
        (t.qa_assignee_person_id !== null || (t.original_estimate_seconds ?? 0) === 0);
      const extra = (assigneeOwnsQa ? qaPlanned : 0) + shareFor(t.assignee_person_id);
      rows.push(
        extra > 0
          ? { ...t, original_estimate_seconds: (t.original_estimate_seconds ?? 0) + extra }
          : t,
      );

      const addRole = (id, person, planned, status) => {
        if (planned <= 0 && !rowsWithLogs.has(id)) return;
        rows.push({
          ...t,
          id,
          assignee_person_id: person,
          original_estimate_seconds: planned,
          status,
        });
      };
      if (qaPerson !== undefined) {
        addRole(
          `${t.id}${QA_ROW_SUFFIX}`,
          qaPerson,
          qaPlanned + shareFor(qaPerson),
          t.status === "Testing" ? "In Progress" : t.status,
        );
      }
      for (const person of coByTicket.get(t.id) ?? []) {
        addRole(`${t.id}${CO_ROW_SUFFIX}${person}`, person, coShare, t.status);
      }
      return rows;
    });

  return { open: expand(input.open), done: expand(input.done), worklogs };
}
