// Which attachment types count as "docs and API contracts" for Confluence
// sync -- deliberately excludes screenshots (83% of all ticket attachments,
// confirmed 2026-11-05: 3123 of 3779), recordings, and anything
// security-sensitive (.key/.csr/.ovpn/.conf/.cfg) that must never land in a
// broadly-shared wiki.
const ALLOWED_EXTENSIONS = new Set([
  "docx",
  "pdf",
  "md",
  "txt",
  "xlsx",
  "xls",
  "csv",
  "pptx",
  "json",
  "sql",
  "html",
  "js",
  "drawio",
]);

// Confluence attachment uploads 500 (not a clean 413) past some size on
// this site -- confirmed live 2026-11-06: a 250MB CSV on TT-348 failed
// every retry. Cut off well under that rather than burning retries on a
// guaranteed failure; genuine docs/contracts are never this large.
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50MB

export function shouldSyncAttachment(filename, size) {
  const match = filename.match(/\.([a-zA-Z0-9]+)$/);
  if (!match) return false;
  if (!ALLOWED_EXTENSIONS.has(match[1].toLowerCase())) return false;
  if (typeof size === "number" && size > MAX_ATTACHMENT_BYTES) return false;
  return true;
}
