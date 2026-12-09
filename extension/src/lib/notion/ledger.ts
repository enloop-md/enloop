/**
 * The version ledger: the "Enloop versions" table on the root page, one row
 * per version of one script page. It is the only place version numbers live
 * in Notion, and it is what makes a version *committed* — a script page
 * whose text does not hash to its newest row holds an edit nobody has
 * recorded yet.
 *
 * Pure functions over rows already read; `notion-sync.ts` does the calls.
 */
import type { RawRow } from "./notion-tools.js";

export type LedgerEvent = "version" | "archived" | "restored";
export type LedgerSource = "enloop" | "notion";

export interface LedgerRow {
  script: string;
  version: string;
  event: LedgerEvent;
  hash: string;
  /** ISO instant at which the page held this text. */
  at: string;
  author: string;
  source: LedgerSource;
  comment: string;
  created: string;
}

export interface LedgerVersion {
  /** Whole number as a string: "1", "2", … */
  version: string;
  hash: string;
  at: string;
  author: string;
  source: LedgerSource;
  comment: string;
}

export interface CaseLedger {
  versions: LedgerVersion[];
  archived: boolean;
}

export function parseRow(raw: RawRow): LedgerRow | null {
  const script = (raw.Script ?? "").replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(script)) return null;
  const event = raw.Event === "archived" || raw.Event === "restored" ? raw.Event : "version";
  return {
    script,
    version: (raw.Version ?? "").trim(),
    event,
    hash: (raw.Hash ?? "").trim(),
    at: (raw.At ?? "").trim() || (raw.Created ?? ""),
    author: raw.Author ?? "",
    source: raw.Source === "notion" ? "notion" : "enloop",
    comment: raw.Comment ?? "",
    created: raw.Created ?? "",
  };
}

/** What a row is written as. Every property is text or a select name. */
export function rowProperties(row: Omit<LedgerRow, "created">, caseTitle: string): RawRow {
  return {
    Name: row.event === "version" ? `${caseTitle} · v${row.version}` : `${caseTitle} · ${row.event}`,
    Script: row.script,
    Version: row.version,
    Event: row.event,
    Hash: row.hash,
    At: row.at,
    Author: row.author,
    Source: row.source,
    Comment: row.comment,
  };
}

/**
 * Rows → the history of each script, by these rules:
 *
 * 1. A script's rows, in creation order, are its history.
 * 2. Two consecutive version rows with the same hash are one version — two
 *    browsers recorded the same edit — and the earlier row is the version.
 * 3. A version number already taken by an earlier row (two browsers saved
 *    different text at once) moves to the next free number. Every reader
 *    applies the same rule to the same rows, so they agree without anyone
 *    rewriting the table.
 * 4. A case is archived when its newest archived/restored row says so.
 */
export function readLedger(rows: LedgerRow[]): Map<string, CaseLedger> {
  const ordered = [...rows].sort((a, b) => a.created.localeCompare(b.created));
  const out = new Map<string, CaseLedger>();
  for (const row of ordered) {
    let entry = out.get(row.script);
    if (!entry) out.set(row.script, (entry = { versions: [], archived: false }));
    if (row.event !== "version") {
      entry.archived = row.event === "archived";
      continue;
    }
    const last = entry.versions[entry.versions.length - 1];
    if (last && last.hash === row.hash) continue;
    const highest = entry.versions.reduce((max, v) => Math.max(max, Number(v.version) || 0), 0);
    const claimed = Number(row.version);
    const number = Number.isInteger(claimed) && claimed > highest ? claimed : highest + 1;
    entry.versions.push({
      version: String(number),
      hash: row.hash,
      at: row.at,
      author: row.author,
      source: row.source,
      comment: row.comment,
    });
  }
  return out;
}

export function latestOf(ledger: CaseLedger | undefined): LedgerVersion | null {
  return ledger?.versions[ledger.versions.length - 1] ?? null;
}

export function nextVersionOf(ledger: CaseLedger | undefined): string {
  const highest = (ledger?.versions ?? []).reduce((max, v) => Math.max(max, Number(v.version) || 0), 0);
  return String(highest + 1);
}
