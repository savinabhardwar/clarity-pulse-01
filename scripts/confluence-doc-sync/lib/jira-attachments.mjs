import { withRetry, isRetryableHttpStatus } from "../../jira-sync/lib/retry.mjs";

const JIRA_BASE = process.env.JIRA_BASE_URL;

// Credentials are read when a request is built (not at import time), so a
// missing variable fails the call that needs it with a clear message.
function authHeader() {
  const { JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
  if (!JIRA_EMAIL || !JIRA_API_TOKEN) throw new Error("JIRA_EMAIL / JIRA_API_TOKEN not set");
  return "Basic " + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64");
}

// Pages through every issue with at least one attachment in the given
// project, returning {key, summary, attachments: [{id, filename, size}]}.
export async function fetchIssuesWithAttachments(projectName) {
  const issues = [];
  let nextPageToken;
  do {
    const body = await withRetry(
      async () => {
        const res = await fetch(`${JIRA_BASE}/rest/api/3/search/jql`, {
          method: "POST",
          headers: { Authorization: authHeader(), "Content-Type": "application/json" },
          body: JSON.stringify({
            jql: `project = "${projectName}" AND attachments is not EMPTY ORDER BY key ASC`,
            fields: ["summary", "attachment"],
            maxResults: 100,
            nextPageToken,
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          const err = new Error(`Jira search failed for ${projectName}: ${res.status} ${text}`);
          err.status = res.status;
          throw err;
        }
        return res.json();
      },
      {
        label: `Jira search(${projectName})`,
        isRetryable: (err) => isRetryableHttpStatus(err.status),
      },
    );
    for (const issue of body.issues) {
      issues.push({
        key: issue.key,
        summary: issue.fields.summary,
        attachments: (issue.fields.attachment || []).map((a) => ({
          id: a.id,
          filename: a.filename,
          size: a.size,
          mimeType: a.mimeType,
        })),
      });
    }
    nextPageToken = body.nextPageToken;
  } while (nextPageToken);
  return issues;
}

export async function downloadAttachment(attachmentId) {
  return withRetry(
    async () => {
      const res = await fetch(`${JIRA_BASE}/rest/api/3/attachment/content/${attachmentId}`, {
        headers: { Authorization: authHeader() },
        redirect: "follow",
      });
      if (!res.ok) {
        const err = new Error(`Download attachment ${attachmentId} failed: ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return Buffer.from(await res.arrayBuffer());
    },
    {
      label: `downloadAttachment(${attachmentId})`,
      isRetryable: (err) => isRetryableHttpStatus(err.status),
    },
  );
}
