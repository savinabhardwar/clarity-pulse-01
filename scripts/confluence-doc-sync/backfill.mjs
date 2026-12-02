// One-time sweep: upload every existing doc/API-contract attachment
// already sitting on Jira tickets into the matching Confluence project
// folder. Safe to re-run -- getOrCreatePage finds the existing per-ticket
// page instead of duplicating it, and uploadIfNew skips attachments
// already uploaded (matched by filename, since Confluence's own version
// history then de-dupes same-name re-uploads).
import fs from "node:fs";
import {
  createPage,
  getFolderChildPages,
  getPage,
  getPageAttachments,
  updatePage,
  uploadAttachment,
} from "../release-notes/lib/confluence-rest.mjs";
import { fetchIssuesWithAttachments, downloadAttachment } from "./lib/jira-attachments.mjs";
import { shouldSyncAttachment } from "./lib/file-filter.mjs";

const config = JSON.parse(
  fs.readFileSync(new URL("../../config/confluence-project-folders.json", import.meta.url)),
);
const SPACE_ID = config.spaceId;

function pageTitleFor(issueKey, docName) {
  // "KEY: <attachment filename>" rather than the Jira summary -- the page
  // is a home for documents, so it is named after the document. The key
  // prefix keeps titles unique per ticket. Confluence titles have a
  // practical length limit -- truncate rather than let the call fail.
  const title = `${issueKey}: ${docName}`;
  return title.length > 200 ? `${title.slice(0, 197)}...` : title;
}

const JIRA_BROWSE = "https://alldaypa.atlassian.net/browse";

// Confluence only SHOWS a page's attachments if the body references them
// (the raw attachment list is buried under "..." > File view). A page whose
// body is just "Attachments from AA-202." looked empty even though the
// files were uploaded fine (seen live 2026-11-11 on AA-202). So the body
// lists every synced file as an attachment link, and embeds an inline
// preview for the types Confluence can actually render.
const PREVIEWABLE = new Set(["pdf", "docx", "pptx", "xlsx"]);
const xmlAttr = (v) =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const xmlText = (v) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cdata = (v) => `<![CDATA[${v.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;

export function attachmentsBodyHtml(issueKey, filenames) {
  const files = [...new Set(filenames)].sort((a, b) => a.localeCompare(b));
  const items = files
    .map(
      (f) =>
        `<li><ac:link><ri:attachment ri:filename="${xmlAttr(f)}" /><ac:plain-text-link-body>${cdata(f)}</ac:plain-text-link-body></ac:link></li>`,
    )
    .join("");
  const previews = files
    .filter((f) => PREVIEWABLE.has(f.split(".").pop().toLowerCase()))
    .map(
      (f) =>
        `<h3>${xmlText(f)}</h3><ac:structured-macro ac:name="view-file" ac:schema-version="1"><ac:parameter ac:name="name"><ri:attachment ri:filename="${xmlAttr(f)}" /></ac:parameter></ac:structured-macro>`,
    )
    .join("");
  return (
    `<p>Attachments from <a href="${JIRA_BROWSE}/${issueKey}">${issueKey}</a>.</p>` +
    (files.length ? `<ul>${items}</ul>${previews}` : "")
  );
}

// Filenames the body currently links to. Confluence rewrites storage markup
// on save (extra attributes), so comparing whole bodies would always
// differ; comparing the linked set is stable and avoids bumping the page
// version on every re-run.
function linkedFilenames(storageHtml) {
  const names = new Set();
  const re = /<ri:attachment\b[^>]*\bri:filename="([^"]*)"/g;
  let m;
  while ((m = re.exec(storageHtml ?? ""))) {
    names.add(
      m[1]
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&"),
    );
  }
  return names;
}

async function ensureBodyListsAttachments(pageId, issueKey, filenames, title, stats) {
  const page = await getPage(pageId);
  const have = linkedFilenames(page.body?.storage?.value);
  const want = new Set(filenames);
  const sameLinks = have.size === want.size && [...want].every((f) => have.has(f));
  if (sameLinks && page.title === title) return;
  await updatePage(pageId, {
    title,
    bodyHtml: attachmentsBodyHtml(issueKey, filenames),
    version: page.version.number + 1,
  });
  stats.pagesUpdated++;
  console.log(`  ~ ${issueKey}: page ${pageId} "${title}" lists ${filenames.length} attachment(s)`);
}

async function getOrCreatePage(folderId, issueKey, title) {
  const existing = await getFolderChildPages(folderId);
  // Match on the "KEY:" prefix, not the full title: the title now follows
  // the attachment name, which can change (a new file sorting first), and
  // pages created earlier carry the old Jira-summary title. The caller
  // renames the page to the current title.
  const match = existing.find((p) => p.title === title || p.title.startsWith(`${issueKey}:`));
  if (match) return match.id;
  try {
    const page = await createPage({
      spaceId: SPACE_ID,
      parentId: folderId,
      title,
      bodyHtml: `<p>Attachments from <a href="https://alldaypa.atlassian.net/browse/${issueKey}">${issueKey}</a>.</p>`,
    });
    return page.id;
  } catch (err) {
    // Seen live 2026-11-05 on a resumed run: Confluence 400s with "a page
    // with this title already exists" even though the fresh child-page
    // listing above didn't contain it (summary text can differ slightly
    // from when the page was first created, e.g. a ticket title edit) --
    // re-fetch and retry a loose match rather than treating this as fatal.
    if (!/already exists/i.test(err.message)) throw err;
    const retried = await getFolderChildPages(folderId);
    const looseMatch = retried.find(
      (p) => p.title.trim().toLowerCase() === title.trim().toLowerCase(),
    );
    if (looseMatch) return looseMatch.id;
    const prefixMatch = retried.find((p) => p.title.startsWith(`${issueKey}:`));
    if (prefixMatch) return prefixMatch.id;
    throw err;
  }
}

async function syncIssue(folderId, issue, stats) {
  const docs = issue.attachments
    .filter((a) => shouldSyncAttachment(a.filename, a.size))
    .sort((a, b) => a.filename.localeCompare(b.filename));
  if (docs.length === 0) return;

  // First file by name keeps the title stable between runs.
  const title = pageTitleFor(issue.key, docs[0].filename);
  const pageId = await getOrCreatePage(folderId, issue.key, title);
  const alreadyOnPage = new Set((await getPageAttachments(pageId)).map((a) => a.title));

  const present = new Set(docs.map((d) => d.filename).filter((f) => alreadyOnPage.has(f)));
  for (const att of docs) {
    if (alreadyOnPage.has(att.filename)) {
      stats.skipped++;
      continue;
    }
    try {
      const bytes = await downloadAttachment(att.id);
      await uploadAttachment(pageId, att.filename, bytes, att.mimeType);
      present.add(att.filename);
      stats.uploaded++;
      console.log(`  + ${issue.key}/${att.filename} -> page ${pageId}`);
    } catch (err) {
      // A single attachment failing (e.g. a transient Confluence 500,
      // seen live on 2026-11-05 for TT-348) shouldn't abort the entire
      // run -- it's safe to resume later since this script is idempotent
      // (skips filenames already on the page), but there's no reason to
      // lose the rest of a multi-hundred-ticket run over one flaky upload.
      stats.failed++;
      console.error(`  ! ${issue.key}/${att.filename} failed: ${err.message}`);
    }
  }

  // Link only files that really are on the page, so a failed upload can't
  // leave a dangling link; it gets linked on the next (idempotent) run.
  if (present.size > 0)
    await ensureBodyListsAttachments(pageId, issue.key, [...present], title, stats);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const onlyProject = process.argv.find((a) => a.startsWith("--project="))?.split("=")[1];
  const onlyIssue = process.argv.find((a) => a.startsWith("--issue="))?.split("=")[1];

  const stats = { uploaded: 0, skipped: 0, failed: 0, issuesTouched: 0, pagesUpdated: 0 };

  for (const [projectKey, { name, folderId }] of Object.entries(config.projects)) {
    if (onlyProject && projectKey !== onlyProject) continue;

    console.log(`\n=== ${projectKey} (${name}) -> folder ${folderId} ===`);
    const issues = await fetchIssuesWithAttachments(name);
    for (const issue of issues) {
      if (onlyIssue && issue.key !== onlyIssue) continue;
      const docs = issue.attachments.filter((a) => shouldSyncAttachment(a.filename, a.size));
      if (docs.length === 0) continue;
      stats.issuesTouched++;

      if (dryRun) {
        console.log(`  [dry-run] ${issue.key}: ${docs.map((d) => d.filename).join(", ")}`);
        continue;
      }
      try {
        await syncIssue(folderId, issue, stats);
      } catch (err) {
        // Whatever the cause (page-title conflict, Jira/Confluence
        // transient error), one bad issue must not abort a run covering
        // hundreds of tickets -- it's safe to resume later since this
        // script is idempotent.
        stats.failed++;
        console.error(`  ! ${issue.key} failed: ${err.message}`);
      }
    }
  }

  console.log("\n=== done ===");
  console.log(stats);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
