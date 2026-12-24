// Jira comments arrive as Atlassian Document Format (a JSON tree), not text.

const BLOCKS = new Set([
  "paragraph",
  "heading",
  "listItem",
  "blockquote",
  "codeBlock",
  "tableRow",
  "rule",
  "mediaSingle",
  "mediaGroup",
]);

function walk(node, out) {
  if (!node) return;
  switch (node.type) {
    case "text": {
      out.push(node.text ?? "");
      return;
    }
    case "hardBreak":
      out.push("\n");
      return;
    case "mention":
    case "emoji":
    case "status":
      out.push(node.attrs?.text ?? "");
      return;
    case "date": {
      const ms = Number(node.attrs?.timestamp);
      if (ms) out.push(new Date(ms).toISOString().slice(0, 10));
      return;
    }
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      out.push(node.attrs?.url ?? "");
      return;
    case "media":
    case "mediaInline":
      out.push("[attachment]");
      return;
  }
  if (node.type === "listItem") out.push("- ");
  for (const child of node.content ?? []) walk(child, out);
  if (node.type === "tableCell" || node.type === "tableHeader") out.push(" ");
  if (BLOCKS.has(node.type)) out.push("\n");
}

/** Pure: a comment body (ADF, or plain text from older APIs) -> readable text. */
export function commentText(body) {
  if (typeof body === "string") return body.trim();
  const out = [];
  walk(body, out);
  return out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

// The dashboards that show this text open without a login. Real comments have
// held switch configs with password hashes, internal addresses and customer
// contacts, so a comment with any of these is withheld whole: masking only the
// matched part of a pasted config would leave the rest of it readable.
const SENSITIVE = [
  // "password: hunter2", "api key = abc123" -- a value mixing letters and digits
  /\b(?:pass(?:word|code|wd|phrase)|pwd|secret|psk|api[ _-]?key|access[ _-]?key|token)\b["']?\s*(?:is|[:=])?\s*["'`]?(?=[^\s"'`]*\d)(?=[^\s"'`]*[a-z])[^\s"'`<>{}]{6,}/i,
  // Hashed passwords as in Cisco and Unix configs: $9$..., $6$...
  /\$\d[a-z]?\$\S{6,}/,
  /\b(?:enable|username \S+) (?:secret|password)\b/i,
  /-----BEGIN [A-Z ]*(?:KEY|CERTIFICATE)-----/,
  // Well-known key shapes: AWS, GitHub, Slack, OpenAI/Anthropic, Atlassian, Google, JWT
  /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|sk-[\w-]{20,}|ATATT[\w=-]{20,}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/,
  // user:pass@host
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i,
  // IPv4 address
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/,
  // Network device layout and config
  /\b(?:vlans?|switchport|running-config|iptables|ipsec|dot1q)\b|\bGi\d+\/\d+/i,
  // Email address, phone number
  /[\w.+-]+@[\w-]+\.\w{2,}/,
  /(?:\+|\b0)\d(?:[ ()-]?\d){8,13}\b/,
];

/** Pure: true when a comment holds something that must not leave Jira. */
export function isSensitive(text) {
  return SENSITIVE.some((re) => re.test(text));
}

const RECENT = 3;
const MAX_CHARS = 500;
const BOT_AUTHOR = "Automation for Jira";

/**
 * Pure: the latest few comments, newest first, as stored in
 * ticket_details.recent_comments. `text` is null for a withheld comment.
 */
export function recentComments(comments) {
  return (comments ?? [])
    .filter((c) => c.author?.displayName !== BOT_AUTHOR)
    .sort((a, b) => new Date(b.created) - new Date(a.created))
    .slice(0, RECENT)
    .map((c) => {
      const text = commentText(c.body);
      return {
        by: c.author?.displayName ?? null,
        at: c.created,
        // Judged on the full text, before shortening.
        text: isSensitive(text)
          ? null
          : text.length > MAX_CHARS
            ? `${text.slice(0, MAX_CHARS).trimEnd()}…`
            : text,
      };
    });
}
