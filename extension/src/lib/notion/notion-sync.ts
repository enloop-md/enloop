/**
 * Everything that moves data between a Notion root page and its local
 * working copy: pull, commit, adopt, history, and the run-page mirror.
 *
 * The working copy is an ordinary Enloop folder (`test-cases/`, `runs/`, …)
 * on browser-private storage, read and written by an `FsaDataStore`. This
 * class writes the handful of files that store must not invent for itself —
 * a version file whose number the ledger chose, a case folder named after
 * its Notion page — plus three files of its own:
 *
 *   sync.json                              the ledger as last read
 *   test-cases/<pageId>/notion.json        the page address and its tail
 *   runs/<pageId>/<runId>/notion.json      the run page and what was pushed
 *
 * The rule the whole design hangs on (PLAN-NOTION N4): a version is a
 * content hash, and the ledger row is the commit. A script page whose text
 * does not hash to its newest row holds an *unrecorded edit* — a person
 * typed in Notion, an agent wrote the page, or Enloop died between writing
 * the body and writing the row. All three are handled the same way: the
 * text is recorded as the next version. Nothing is ever overwritten unread.
 */
import {
  caseBookkeepingSchema,
  parseCaseDocument,
  renderRunReport,
  runFileSchema,
  versionFileName,
  versionIdFromFileName,
  type VersionSummary,
} from "@tcm/shared";
import { describeError, NotionConflictError, NotionUnavailableError } from "../errors.js";
import {
  getDir,
  listDirNames,
  listFileNames,
  nowIso,
  readBinaryFile,
  readJson,
  readTextFile,
  tryGetDir,
  tryReadTextFile,
  writeJson,
  writeTextFile,
} from "../fs-utils.js";
import {
  latestOf,
  nextVersionOf,
  parseRow,
  readLedger,
  rowProperties,
  type CaseLedger,
  type LedgerRow,
} from "./ledger.js";
import { fromNotion, hashCase, hashText, proseToNotion, toNotion } from "./notion-markdown.js";
import type { FetchedPage, NotionTools } from "./notion-tools.js";

export interface NotionConfig {
  rootPageId: string;
  rootUrl: string;
  ledgerDataSourceUrl: string;
  workspaceName: string;
  userName: string;
  userId: string;
  canReadHistory: boolean;
  canUpload: boolean;
}

export interface NotionSyncStatus {
  syncing: boolean;
  /** The last sync or push failure, in words; null when the last one worked. */
  error: string | null;
  /** Pages under the root that do not parse as cases. Left alone. */
  notCases: Array<{ title: string; url: string }>;
  /** Titles of cases whose page is no longer under the root. */
  missing: string[];
  lastPulledAt: string | null;
}

interface SyncFile {
  rows: LedgerRow[];
  ledgerUrl: string;
  lastPulledAt: string | null;
  notCases: Array<{ title: string; url: string }>;
  missing: string[];
  /** `<pageId>@<version>` of versions page history could not give back. */
  unavailable: string[];
}

interface CaseLink {
  url: string;
  tail: string[];
}

interface RunLink {
  pageId: string | null;
  url: string | null;
  pushedHash: string | null;
  pushedTitle: string | null;
  dirty: boolean;
}

const SYNC_FILE = "sync.json";
const LINK_FILE = "notion.json";
const META_FILE = "meta.json";
const PULL_INTERVAL_MS = 60_000;
const PUSH_DEBOUNCE_MS = 3_000;
/** `notion-view-version` asked for the exact instant of a write can miss it;
 * a little later finds it. Tried in order until the hash matches. */
const HISTORY_OFFSETS_MS = [0, 2_000, 15_000];

const RUN_STATUS_LABEL: Record<string, string> = {
  in_progress: "in progress",
  passed: "passed",
  failed: "failed",
  aborted: "aborted",
};

const SHOT_LINE_RE = /^!\[([^\]]*)\]\(screenshots\/([^)]+)\)\s*$/;

const pad = (n: number) => String(n).padStart(2, "0");

function localStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function readJsonLoose<T>(dir: FileSystemDirectoryHandle, name: string): Promise<T | null> {
  const file = await tryReadTextFile(dir, name);
  if (!file) return null;
  try {
    return JSON.parse(file.text) as T;
  } catch {
    return null;
  }
}

export class NotionSync {
  private state: SyncFile | null = null;
  private ledger = new Map<string, CaseLedger>();
  private status: NotionSyncStatus = {
    syncing: false,
    error: null,
    notCases: [],
    missing: [],
    lastPulledAt: null,
  };
  private pulling: Promise<void> | null = null;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly pushes = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null; running: Promise<void> | null; again: boolean }
  >();

  constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly tools: NotionTools,
    private readonly config: NotionConfig,
    private readonly hooks: {
      onChange(): void;
      onStatus(status: NotionSyncStatus): void;
    },
  ) {}

  // ── state ────────────────────────────────────────────────────────────

  private async load(): Promise<SyncFile> {
    if (this.state) return this.state;
    const saved = await readJsonLoose<Partial<SyncFile>>(this.root, SYNC_FILE);
    this.state = {
      rows: saved?.rows ?? [],
      ledgerUrl: saved?.ledgerUrl ?? this.config.ledgerDataSourceUrl,
      lastPulledAt: saved?.lastPulledAt ?? null,
      notCases: saved?.notCases ?? [],
      missing: saved?.missing ?? [],
      unavailable: saved?.unavailable ?? [],
    };
    this.ledger = readLedger(this.state.rows);
    this.setStatus({
      notCases: this.state.notCases,
      missing: this.state.missing,
      lastPulledAt: this.state.lastPulledAt,
    });
    return this.state;
  }

  private async save(): Promise<void> {
    if (this.state) await writeJson(this.root, SYNC_FILE, this.state);
  }

  private setStatus(patch: Partial<NotionSyncStatus>): void {
    this.status = { ...this.status, ...patch };
    this.hooks.onStatus(this.status);
  }

  private setRows(rows: LedgerRow[]): void {
    if (!this.state) return;
    this.state.rows = rows;
    this.ledger = readLedger(rows);
  }

  private locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.locks.set(key, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.locks.get(key) === next) this.locks.delete(key);
      });
    return next;
  }

  // ── local files ──────────────────────────────────────────────────────

  private async caseDir(id: string, create = false): Promise<FileSystemDirectoryHandle | null> {
    if (create) {
      const cases = await getDir(this.root, "test-cases", { create: true });
      return getDir(cases, id, { create: true });
    }
    const cases = await tryGetDir(this.root, "test-cases");
    return cases ? tryGetDir(cases, id) : null;
  }

  private async localVersions(id: string): Promise<string[]> {
    const dir = await this.caseDir(id);
    const versions = dir ? await tryGetDir(dir, "versions") : null;
    if (!versions) return [];
    return (await listFileNames(versions))
      .map(versionIdFromFileName)
      .filter((v): v is string => v !== null);
  }

  private async readLocalVersion(id: string, version: string): Promise<string | null> {
    const dir = await this.caseDir(id);
    const versions = dir ? await tryGetDir(dir, "versions") : null;
    if (!versions) return null;
    return (await tryReadTextFile(versions, versionFileName(version)))?.text ?? null;
  }

  /** Writes a version file. Returns true when the file is new or changed. */
  private async writeLocalVersion(id: string, version: string, text: string): Promise<boolean> {
    if ((await this.readLocalVersion(id, version)) === text) return false;
    const dir = (await this.caseDir(id, true))!;
    const versions = await getDir(dir, "versions", { create: true });
    await writeTextFile(versions, versionFileName(version), text);
    return true;
  }

  private async readLink(id: string): Promise<CaseLink | null> {
    const dir = await this.caseDir(id);
    return dir ? readJsonLoose<CaseLink>(dir, LINK_FILE) : null;
  }

  private async setLocalArchived(id: string, archived: boolean, create: boolean): Promise<boolean> {
    const dir = await this.caseDir(id, create);
    if (!dir) return false;
    let current: { archived: boolean; imported?: { at: string; file: string } } | null = null;
    try {
      current = caseBookkeepingSchema.parse(await readJsonLoose(dir, META_FILE));
    } catch {
      current = null;
    }
    if (current && current.archived === archived) return false;
    await writeJson(dir, META_FILE, { ...current, archived });
    return true;
  }

  // ── reconcile one page ───────────────────────────────────────────────

  /**
   * Brings one fetched script page and the local copy into agreement, and
   * records an unrecorded edit as the next version. The caller has already
   * refreshed this script's ledger rows.
   */
  private async reconcile(
    page: FetchedPage,
  ): Promise<{ isCase: false } | { isCase: true; version: string; adopted: boolean; changed: boolean }> {
    const state = await this.load();
    const { markdown, tail } = fromNotion(page.title, page.body);
    try {
      parseCaseDocument(markdown, { version: "1", createdAt: nowIso() });
    } catch {
      return { isCase: false };
    }
    const hash = await hashCase(markdown);
    const known = this.ledger.get(page.id);
    const latest = latestOf(known);
    let version = latest?.version ?? "1";
    let adopted = false;

    if (!latest || latest.hash !== hash) {
      version = nextVersionOf(known);
      const editors = latest ? await this.tools.editorsSince(page.id, latest.at) : [];
      const row: Omit<LedgerRow, "created"> = {
        script: page.id,
        version,
        event: "version",
        hash,
        at: page.asOf,
        author: editors.join(", ") || "edited in Notion",
        source: "notion",
        comment: latest ? "Edited in Notion" : "Found in Notion",
      };
      await this.tools.addLedgerRow(state.ledgerUrl, rowProperties(row, page.title));
      this.setRows([...state.rows, { ...row, created: nowIso() }]);
      adopted = true;
      void this.tools
        .comment(page.id, `Enloop v${version} — recorded an edit made in Notion`)
        .catch(() => undefined);
    }

    const dir = (await this.caseDir(page.id, true))!;
    let changed = await this.writeLocalVersion(page.id, version, markdown);
    await writeJson(dir, LINK_FILE, { url: page.url, tail } satisfies CaseLink);
    if ((await readJsonLoose(dir, META_FILE)) === null) {
      await writeJson(dir, META_FILE, { archived: false });
      changed = true;
    }
    if (adopted) await this.save();
    return { isCase: true, version, adopted, changed };
  }

  /** Re-reads one script's ledger rows from Notion into the cached table. */
  private async refreshRows(id: string): Promise<void> {
    const state = await this.load();
    const fresh = (await this.tools.queryLedger(state.ledgerUrl, id, "high"))
      .map(parseRow)
      .filter((row): row is LedgerRow => row !== null);
    this.setRows([...state.rows.filter((row) => row.script !== id), ...fresh]);
  }

  // ── pull ─────────────────────────────────────────────────────────────

  /** Starts a pull when the last one is older than a minute. Returns at
   * once; the Library re-lists when the pull reports a change. */
  pullIfDue(): void {
    void this.load().then((state) => {
      const last = state.lastPulledAt ? Date.parse(state.lastPulledAt) : 0;
      if (Date.now() - last >= PULL_INTERVAL_MS) void this.pull().catch(() => undefined);
    });
  }

  pull(): Promise<void> {
    this.pulling ??= this.runPull().finally(() => {
      this.pulling = null;
    });
    return this.pulling;
  }

  private async runPull(): Promise<void> {
    const state = await this.load();
    this.setStatus({ syncing: true });
    let changed = false;
    try {
      const root = await this.tools.fetchPage(this.config.rootPageId, "low");
      if (root.ledgerDataSourceUrl) state.ledgerUrl = root.ledgerDataSourceUrl;
      else state.ledgerUrl = await this.tools.createLedger(this.config.rootPageId);

      this.setRows(
        (await this.tools.queryLedger(state.ledgerUrl, null, "low"))
          .map(parseRow)
          .filter((row): row is LedgerRow => row !== null),
      );

      const notCases: SyncFile["notCases"] = [];
      const present = new Set<string>();
      const queue = [...root.childPages];
      const worker = async () => {
        for (let child = queue.shift(); child; child = queue.shift()) {
          const current = child;
          await this.locked(`case:${current.id}`, async () => {
            const page = await this.tools.fetchPage(current.id, "low");
            const result = await this.reconcile(page);
            if (!result.isCase) {
              notCases.push({ title: current.title || page.title, url: page.url });
              return;
            }
            present.add(current.id);
            if (result.changed || result.adopted) changed = true;
          });
        }
      };
      await Promise.all([worker(), worker(), worker()]);

      // Archived flags come from the ledger. A local case whose page has
      // left the root is archived here and never deleted: its runs are the
      // only copy of their state.
      const missing: string[] = [];
      const cases = await tryGetDir(this.root, "test-cases");
      for (const id of cases ? await listDirNames(cases) : []) {
        const gone = !present.has(id);
        const archived = gone || (this.ledger.get(id)?.archived ?? false);
        if (await this.setLocalArchived(id, archived, false)) changed = true;
        if (gone && !notCases.some((n) => n.url.includes(id))) {
          const newest = (await this.localVersions(id)).sort((a, b) => Number(b) - Number(a))[0];
          const text = newest ? await this.readLocalVersion(id, newest) : null;
          missing.push(/^#\s+(.*)$/m.exec(text ?? "")?.[1] ?? id);
        }
      }

      state.notCases = notCases;
      state.missing = missing;
      state.lastPulledAt = nowIso();
      await this.save();
      this.setStatus({ syncing: false, error: null, notCases, missing, lastPulledAt: state.lastPulledAt });
      void this.retryDirtyRuns();
      void this.backfill();
    } catch (e) {
      this.setStatus({ syncing: false, error: describeError(e) });
      throw e;
    } finally {
      if (changed) this.hooks.onChange();
    }
  }

  /** One page, brought up to date — before a run freezes its text. Failure
   * is reported in the sync status and otherwise swallowed: a run on the
   * text this browser already has beats no run. */
  async refreshCase(id: string): Promise<void> {
    try {
      const changed = await this.locked(`case:${id}`, async () => {
        const page = await this.tools.fetchPage(id);
        await this.refreshRows(id);
        const result = await this.reconcile(page);
        await this.save();
        return result.isCase && (result.changed || result.adopted);
      });
      if (changed) this.hooks.onChange();
    } catch (e) {
      this.setStatus({ error: describeError(e) });
    }
  }

  // ── commit ───────────────────────────────────────────────────────────

  /** Saves `markdown` as the next version of script page `id`. Returns the
   * version number. */
  async commitVersion(id: string, markdown: string): Promise<string> {
    const parsed = parseCaseDocument(markdown, { version: "1", createdAt: nowIso() });
    return this.locked(`case:${id}`, async () => {
      const state = await this.load();
      const knownBefore = (await this.localVersions(id)).sort((a, b) => Number(b) - Number(a))[0] ?? null;

      const page = await this.tools.fetchPage(id);
      await this.refreshRows(id);
      const before = await this.reconcile(page);
      if (!before.isCase) {
        throw new NotionConflictError(
          "This case's page in Notion no longer reads as a case. Open it in Notion and repair it, or restore an earlier version there, then save again.",
        );
      }
      if (before.adopted || before.version !== knownBefore) {
        await this.save();
        this.hooks.onChange();
        throw new NotionConflictError(
          `This case was changed in Notion after you opened it — that change is now v${before.version}. Your text is still in the editor: copy it, reload the case, then apply your change.`,
        );
      }

      const link = await this.readLink(id);
      const { title, body } = toNotion(markdown, link?.tail ?? []);
      if (title && title !== page.title) await this.tools.setTitle(id, title);
      await this.tools.replaceContent(id, body);

      // Notion stores blocks, not our text. The version is what it gives back.
      const back = await this.tools.fetchPage(id);
      const stored = fromNotion(back.title, back.body);
      const version = nextVersionOf(this.ledger.get(id));
      const row: Omit<LedgerRow, "created"> = {
        script: id,
        version,
        event: "version",
        hash: await hashCase(stored.markdown),
        at: back.asOf,
        author: this.config.userName,
        source: "enloop",
        comment: parsed.changeNote || "Edited in Enloop",
      };
      // The commit. Before this line the page holds an unrecorded edit, and
      // the next sync records it; after it, the version exists.
      await this.tools.addLedgerRow(state.ledgerUrl, rowProperties(row, back.title));
      this.setRows([...state.rows, { ...row, created: nowIso() }]);

      await this.writeLocalVersion(id, version, stored.markdown);
      const dir = (await this.caseDir(id, true))!;
      await writeJson(dir, LINK_FILE, { url: back.url, tail: stored.tail } satisfies CaseLink);
      await this.save();
      void this.tools
        .comment(id, `Enloop v${version} — ${row.comment} — ${this.config.userName}`)
        .catch(() => undefined);
      return version;
    });
  }

  /** Creates a script page under the root from `markdown`; returns its id. */
  async createCase(markdown: string, importedFrom?: string): Promise<string> {
    const parsed = parseCaseDocument(markdown, { version: "1", createdAt: nowIso() });
    const state = await this.load();
    const { title, body } = toNotion(markdown);
    const created = await this.tools.createPage(this.config.rootPageId, title || parsed.title, body);
    return this.locked(`case:${created.id}`, async () => {
      const back = await this.tools.fetchPage(created.id);
      const stored = fromNotion(back.title, back.body);
      const row: Omit<LedgerRow, "created"> = {
        script: created.id,
        version: "1",
        event: "version",
        hash: await hashCase(stored.markdown),
        at: back.asOf,
        author: this.config.userName,
        source: "enloop",
        comment: importedFrom ? `Imported from ${importedFrom}` : "Created in Enloop",
      };
      await this.tools.addLedgerRow(state.ledgerUrl, rowProperties(row, back.title));
      this.setRows([...state.rows, { ...row, created: nowIso() }]);

      const dir = (await this.caseDir(created.id, true))!;
      await this.writeLocalVersion(created.id, "1", stored.markdown);
      await writeJson(dir, LINK_FILE, { url: back.url, tail: stored.tail } satisfies CaseLink);
      await writeJson(dir, META_FILE, {
        archived: false,
        ...(importedFrom !== undefined ? { imported: { at: nowIso(), file: importedFrom } } : {}),
      });
      await this.save();
      void this.tools
        .comment(created.id, `Enloop v1 — ${row.comment} — ${this.config.userName}`)
        .catch(() => undefined);
      return created.id;
    });
  }

  /** Records the archived flag in the ledger. The page itself stays put. */
  async recordArchived(id: string, archived: boolean): Promise<void> {
    const state = await this.load();
    const text = await this.readLocalVersion(
      id,
      (await this.localVersions(id)).sort((a, b) => Number(b) - Number(a))[0] ?? "1",
    );
    const row: Omit<LedgerRow, "created"> = {
      script: id,
      version: "",
      event: archived ? "archived" : "restored",
      hash: "",
      at: nowIso(),
      author: this.config.userName,
      source: "enloop",
      comment: "",
    };
    await this.tools.addLedgerRow(
      state.ledgerUrl,
      rowProperties(row, /^#\s+(.*)$/m.exec(text ?? "")?.[1] ?? id),
    );
    this.setRows([...state.rows, { ...row, created: nowIso() }]);
    await this.save();
  }

  // ── history ──────────────────────────────────────────────────────────

  async listVersions(id: string): Promise<VersionSummary[] | null> {
    const state = await this.load();
    const known = this.ledger.get(id);
    if (!known || known.versions.length === 0) return null;
    const local = new Set(await this.localVersions(id));
    const out: VersionSummary[] = [];
    for (const v of known.versions) {
      let stepCount = 0;
      if (local.has(v.version)) {
        try {
          const text = await this.readLocalVersion(id, v.version);
          stepCount = parseCaseDocument(text ?? "", { version: v.version, createdAt: v.at }).steps.length;
        } catch {
          stepCount = 0;
        }
      }
      out.push({
        version: v.version,
        changeNote: v.comment,
        createdAt: v.at,
        stepCount,
        author: v.author,
        available:
          local.has(v.version) ||
          (this.config.canReadHistory && !state.unavailable.includes(`${id}@${v.version}`)),
      });
    }
    return out;
  }

  /** Makes sure `versions/v<n>.md` exists locally, reading it out of
   * Notion's page history when it does not. */
  async ensureVersion(id: string, version: string, priority: "high" | "low" = "high"): Promise<void> {
    if ((await this.readLocalVersion(id, version)) !== null) return;
    const state = await this.load();
    const entry = this.ledger.get(id)?.versions.find((v) => v.version === version);
    const gone = new NotionUnavailableError(
      "Notion no longer has this version — the workspace keeps page history for a limited time.",
    );
    if (!entry || !this.config.canReadHistory) throw gone;
    const base = Date.parse(entry.at);
    if (Number.isNaN(base)) throw gone;
    for (const offset of HISTORY_OFFSETS_MS) {
      const seen = await this.tools.viewVersion(id, new Date(base + offset).toISOString(), priority);
      if (!seen) continue;
      const { markdown } = fromNotion(seen.title, seen.body);
      if ((await hashCase(markdown)) === entry.hash) {
        await this.writeLocalVersion(id, version, markdown);
        return;
      }
    }
    const key = `${id}@${version}`;
    if (!state.unavailable.includes(key)) {
      state.unavailable.push(key);
      await this.save();
    }
    throw gone;
  }

  /** Caches older versions while page history still has them. Quiet: a
   * version that cannot be read is simply marked unavailable. */
  private async backfill(): Promise<void> {
    if (!this.config.canReadHistory) return;
    const state = await this.load();
    for (const [id, known] of this.ledger) {
      const local = new Set(await this.localVersions(id));
      if (local.size === 0) continue;
      for (const v of [...known.versions].reverse()) {
        if (local.has(v.version) || state.unavailable.includes(`${id}@${v.version}`)) continue;
        await this.ensureVersion(id, v.version, "low").catch(() => undefined);
      }
    }
  }

  async externalUrl(id: string): Promise<string | null> {
    return (await this.readLink(id))?.url ?? null;
  }

  // ── run pages ────────────────────────────────────────────────────────

  private async runDir(caseId: string, runId: string): Promise<FileSystemDirectoryHandle | null> {
    const runs = await tryGetDir(this.root, "runs");
    const ofCase = runs ? await tryGetDir(runs, caseId) : null;
    return ofCase ? tryGetDir(ofCase, runId) : null;
  }

  /** Marks the run as needing a push and schedules one. `flush` pushes now
   * (a run starting or finishing); otherwise changes are batched. */
  touchRun(caseId: string, runId: string, flush = false): void {
    const key = `${caseId}/${runId}`;
    let slot = this.pushes.get(key);
    if (!slot) this.pushes.set(key, (slot = { timer: null, running: null, again: false }));
    if (slot.timer) clearTimeout(slot.timer);
    const entry = slot;
    const fire = () => {
      entry.timer = null;
      if (entry.running) {
        entry.again = true;
        return;
      }
      entry.running = this.pushRun(caseId, runId)
        .catch((e) => this.setStatus({ error: `A run page was not updated: ${describeError(e)}` }))
        .finally(() => {
          entry.running = null;
          if (entry.again) {
            entry.again = false;
            this.touchRun(caseId, runId);
          }
        });
    };
    if (flush) fire();
    else slot.timer = setTimeout(fire, PUSH_DEBOUNCE_MS);
  }

  private async retryDirtyRuns(): Promise<void> {
    const runs = await tryGetDir(this.root, "runs");
    if (!runs) return;
    for (const caseId of await listDirNames(runs)) {
      const ofCase = await getDir(runs, caseId);
      for (const runId of await listDirNames(ofCase)) {
        const link = await readJsonLoose<RunLink>(await getDir(ofCase, runId), LINK_FILE);
        if (link?.dirty) this.touchRun(caseId, runId, true);
      }
    }
  }

  private async pushRun(caseId: string, runId: string): Promise<void> {
    const dir = await this.runDir(caseId, runId);
    if (!dir) return;
    const link: RunLink = (await readJsonLoose<RunLink>(dir, LINK_FILE)) ?? {
      pageId: null,
      url: null,
      pushedHash: null,
      pushedTitle: null,
      dirty: true,
    };
    // Written first: if anything below fails, the run is known to be behind.
    await writeJson(dir, LINK_FILE, { ...link, dirty: true });

    const [{ text: caseText }, run] = await Promise.all([
      readTextFile(dir, "case.md"),
      readJson(dir, "run.json", runFileSchema),
    ]);
    const finished = run.status !== "in_progress";
    const doc = parseCaseDocument(caseText, { version: run.testCaseVersion, createdAt: run.startedAt });
    // A finished run's report.md carries the console digest the tester
    // agreed to attach; an in-progress run is rendered from its state.
    const report =
      (finished ? (await tryReadTextFile(dir, "report.md"))?.text : undefined) ?? renderRunReport(doc, run);

    const title = `Run ${localStamp(run.startedAt)} · v${run.testCaseVersion} · ${RUN_STATUS_LABEL[run.status] ?? run.status}`;
    const fingerprint = await hashText(`${title}\n${report}`);
    if (link.pageId && link.pushedHash === fingerprint && !link.dirty) {
      await writeJson(dir, LINK_FILE, link);
      return;
    }

    const shotsDir = await tryGetDir(dir, "screenshots");
    const lines: string[] = [];
    let shots = 0;
    let attached = 0;
    for (const line of report.split("\n")) {
      const shot = SHOT_LINE_RE.exec(line);
      if (!shot) {
        lines.push(line);
        continue;
      }
      shots++;
      if (!finished || !this.config.canUpload || !shotsDir) continue;
      try {
        const bytes = await readBinaryFile(shotsDir, shot[2]);
        const source = await this.tools.uploadFile(shot[2], bytes, "image/png");
        lines.push("", `<image source="${source}">${shot[1].replace(/[<>]/g, "")}</image>`, "");
        attached++;
      } catch {
        // Counted below as not attached; the run page still gets its text.
      }
    }
    const notes: string[] = [];
    if (shots > 0 && !finished) {
      notes.push(`📷 ${shots} screenshot${shots === 1 ? "" : "s"} — attached when the run finishes.`);
    } else if (shots > attached) {
      const left = shots - attached;
      notes.push(`📷 ${left} screenshot${left === 1 ? "" : "s"} kept in the browser that made this run.`);
    }
    const body = [
      `<callout icon="🔁">`,
      `\tMirrored from Enloop by ${this.config.userName || "a tester"}. Edits made here are overwritten.`,
      `</callout>`,
      "",
      ...notes.flatMap((note) => [note, ""]),
      proseToNotion(lines.join("\n")),
    ].join("\n");

    let pageId = link.pageId;
    let url = link.url;
    if (!pageId) {
      const created = await this.tools.createPage(caseId, title, body);
      pageId = created.id;
      url = created.url;
    } else {
      await this.tools.replaceContent(pageId, body);
      if (link.pushedTitle !== title) await this.tools.setTitle(pageId, title);
    }
    await writeJson(dir, LINK_FILE, {
      pageId,
      url,
      pushedHash: fingerprint,
      pushedTitle: title,
      dirty: false,
    } satisfies RunLink);
  }
}
