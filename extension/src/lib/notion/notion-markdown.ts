/**
 * Case Markdown ⇄ a Notion page body.
 *
 * A script page holds a case as native Notion blocks, so it reads and edits
 * like a document. Notion stores blocks, not text, and what it hands back is
 * its own Markdown dialect — measured against the live server (PLAN-NOTION
 * section 12), a case comes back with:
 *
 *   - consecutive lines joined into one paragraph with `<br />` between them;
 *   - a blank line after every heading;
 *   - bare addresses and emails turned into links (`[a.test](http://a.test)`);
 *   - `* _ [ ] <` backslash-escaped;
 *   - inline code and bold sometimes spelled `<code>…</code>` / `<b>…</b>`;
 *   - a person's Enter key producing a new paragraph, so two field lines
 *     (`Where:` then `Selector:`) arrive with a blank line between them, which
 *     the case grammar would read as the end of the step's header.
 *
 * `fromNotion` undoes all of that. It is deliberately one-directional about
 * style: the text it returns is the canonical text of the version, the thing
 * that gets hashed and stored. Nothing ever hashes the text that was *sent*.
 *
 * Pure functions, no Notion calls — the only async one is the hash.
 */
import { stripViewerComment } from "@tcm/shared";

/** A child page, a child database or a block the Markdown view cannot show.
 * Never case text: kept aside as the page's "tail" and written back verbatim
 * on every rewrite, because leaving a `<page>` out of `replace_content` asks
 * Notion to delete that subpage. Notion writes these over three lines —
 * the opening tag, the title, the closing tag — or as one self-closed tag. */
const TAIL_OPEN_RE = /^\s*<(page|database|data-source)\b[^>]*>\s*(.*)$/;
const TAIL_SELF_CLOSED_RE = /^\s*<(?:unknown|page|database|data-source)\b[^>]*\/>\s*$/;

/** An empty paragraph, as Notion spells one. */
const EMPTY_BLOCK_RE = /^\s*<(?:p|empty-block)\s*\/>\s*$/;

const FENCE_LINE_RE = /^\s*```/;
const HEADING_RE = /^#{1,6}\s/;

/** The grammar's `Key: value` and `@key value` lines. A blank line between
 * two of these is a paragraph break someone's Enter key made, not a break
 * the grammar should see. */
const FIELD_LINE_RE =
  /^(?:@(?:version|author|project|kind|locations)\b|(?:Tags|Goal|You will|Change note|Selector|Where|Via|Kind|Default|Generator|Match|Crop|Pad|Mark|Point|Callout|Blur|Take|Mode|Colou?r|Caption):)/i;

/** Characters Notion backslash-escapes in running text. */
const UNESCAPE_RE = /\\([\\`*_{}[\]()<>#+\-.!|~$%&=:"'^])/g;

const LINK_RE = /\[((?:\\.|[^\]\\])+)\]\(([^)\s]+)\)/g;

function unescapeText(text: string): string {
  return text.replace(UNESCAPE_RE, "$1");
}

/** `[a.test](http://a.test)` is Notion's auto-link of a bare address, not a
 * link the author wrote: its text and target are the same thing. Collapse
 * it back to the text. A link whose text differs is the author's and stays. */
function collapseAutoLinks(text: string): string {
  return text.replace(LINK_RE, (whole, rawLabel: string, url: string) => {
    const label = unescapeText(rawLabel);
    const bare = url.replace(/\/$/, "");
    const same =
      url === label ||
      bare === label ||
      bare === label.replace(/\/$/, "") ||
      url === `mailto:${label}` ||
      bare === `http://${label}` ||
      bare === `https://${label}`;
    return same ? rawLabel : whole;
  });
}

const INLINE_TAGS: Array<[RegExp, string]> = [
  [/<\/?(?:b|strong)>/g, "**"],
  [/<\/?(?:i|em)>/g, "*"],
  [/<\/?(?:s|del)>/g, "~~"],
];

/** One line of running text (not inside a fence) from Notion's dialect to
 * plain Markdown. Code spans are left exactly as they are. */
function cleanInline(line: string): string {
  // `<code>` first, so what it wraps is treated as a code span below.
  const withTicks = line.replace(/<code>(.*?)<\/code>/g, (_, inner: string) => `\`${inner}\``);
  return withTicks
    .split(/(`[^`\n]*`)/)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      let out = part;
      for (const [re, md] of INLINE_TAGS) out = out.replace(re, md);
      out = out.replace(/<span\b[^>]*>|<\/span>/g, "");
      return unescapeText(collapseAutoLinks(out));
    })
    .join("");
}

/** Whitespace rules shared by both directions, so the hash of a text does
 * not depend on which editor last touched its blank lines. */
export function normaliseCase(markdown: string): string {
  const lines = markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));

  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (line === "") {
      const prev = out[out.length - 1];
      if (prev === undefined || prev === "") continue;
      let j = i + 1;
      while (j < lines.length && lines[j] === "") j++;
      const next = lines[j];
      if (next === undefined) continue;
      // The blank line Notion puts under every heading.
      if (HEADING_RE.test(prev) && !HEADING_RE.test(next) && !FENCE_LINE_RE.test(next)) continue;
      // A paragraph break between two field lines.
      if (FIELD_LINE_RE.test(prev) && FIELD_LINE_RE.test(next)) continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n") + "\n";
}

/**
 * A fetched page → the case Markdown it holds, and the page's tail.
 * Never throws: a page that is not a case simply yields text the case
 * parser will refuse.
 */
export function fromNotion(title: string, fetchedBody: string): { markdown: string; tail: string[] } {
  const tail: string[] = [];
  const body: string[] = [];
  let inFence = false;
  let pending: { tag: string; lines: string[] } | null = null;
  for (const raw of fetchedBody.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE_LINE_RE.test(raw)) {
      inFence = !inFence;
      body.push(raw);
      continue;
    }
    if (inFence) {
      body.push(raw);
      continue;
    }
    if (pending) {
      pending.lines.push(raw.trim());
      if (raw.includes(`</${pending.tag}>`)) {
        tail.push(pending.lines.join("\n"));
        pending = null;
      }
      continue;
    }
    if (TAIL_SELF_CLOSED_RE.test(raw)) {
      tail.push(raw.trim());
      continue;
    }
    const open = TAIL_OPEN_RE.exec(raw);
    if (open) {
      if (open[2].includes(`</${open[1]}>`)) tail.push(raw.trim());
      else pending = { tag: open[1], lines: [raw.trim()] };
      continue;
    }
    if (EMPTY_BLOCK_RE.test(raw)) {
      body.push("");
      continue;
    }
    for (const piece of raw.split(/<br\s*\/?>/)) body.push(cleanInline(piece));
  }
  // An unclosed tag is not a tail entry; give its lines back to the text.
  if (pending) body.push(...pending.lines);
  const cleanTitle = title.replace(/\s+/g, " ").trim();
  return { markdown: normaliseCase(`# ${cleanTitle}\n${body.join("\n")}`), tail };
}

/** Escapes what Notion would otherwise read as markup in running text: a
 * `<` that opens something tag-shaped, and a literal backslash. */
function escapeForNotion(line: string): string {
  return line
    .split(/(`[^`\n]*`)/)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(/\\/g, "\\\\").replace(/<(?=[A-Za-z/!?])/g, "\\<"),
    )
    .join("");
}

/**
 * Case Markdown → the page title and body to send. Drops the title line and
 * the generated viewer comment; `tail` (child pages and the like, from the
 * last fetch) is appended so a rewrite never orphans a run page.
 */
export function toNotion(caseMarkdown: string, tail: string[] = []): { title: string; body: string } {
  const lines = normaliseCase(stripViewerComment(caseMarkdown)).split("\n");
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  const title = lines[i]?.startsWith("# ") ? lines[i].slice(2).trim() : "";
  if (title) i++;

  const out: string[] = [];
  let inFence = false;
  for (const line of lines.slice(i)) {
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
    } else {
      out.push(inFence ? line : escapeForNotion(line));
    }
  }
  let body = out.join("\n").trim();
  if (tail.length) body += `\n\n${tail.join("\n")}`;
  return { title, body: `${body}\n` };
}

/** Any Markdown Enloop renders itself (a run report) → text Notion will not
 * misread: the same escaping `toNotion` applies, fences left alone. */
export function proseToNotion(markdown: string): string {
  let inFence = false;
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : escapeForNotion(line);
    })
    .join("\n");
}

/** SHA-256 of any text, hex, first 16 characters. */
export async function hashText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 of the normalised text, hex, first 16 characters. */
export async function hashCase(markdown: string): Promise<string> {
  return hashText(normaliseCase(markdown));
}
