# Enloop Notion storage — implementation plan

## 1. Goal

A Notion page becomes a storage, beside folders. The Library lists its cases
with everyone else's, a run executes exactly as it does today, and what the
team sees in Notion is:

```
Checkout QA                      ← the page the user selected (the "root")
├── Enloop versions              ← inline database: the version ledger
├── Sign in with SSO             ← a script: one subpage per case
│   ├── Run 2026-12-03 14:02 · v3 · passed      ← one subpage per run
│   └── Run 2026-12-03 16:40 · v4 · in progress
└── Sync a contact to the mailer
```

- **Scripts are subpages of the root.** The page title is the case title, the
  page body is the case Markdown.
- **Runs are subpages of their script page**, created when the run starts and
  kept current while it is in progress.
- **Versions are Notion's own page versions.** Enloop stores no second copy of
  old text in Notion; it records *which moment* of the page's history each
  version is, and reads it back from page history.
- **People edit pages.** An edit made in Notion is never lost and never
  silent: the next sync records it as a version, with who and when.

### Non-goals for this pass

- **Suites.** A Notion storage holds standalone cases. `createSuite` on one
  throws *"Suites are not available in a Notion storage yet."* and the
  creation screens do not offer a Notion storage as a suite target.
- **The agent channel.** Questions, commands and mid-run version swaps need a
  process watching a folder. A Notion storage reports no agent presence, so
  the panel shows what it already shows when nobody is serving.
- **Shared environments and free runs.** Both work, and both stay in this
  browser (section 4.1). Nothing mirrors them to Notion.
- **Continuing a run in another browser.** The run page in Notion is a
  mirror, not the run's state.
- **Other people's runs in the panel.** Run history lists the runs made in
  this browser; everyone's run pages are in Notion.
- **Skills writing to Notion.** `enloop-case.mjs` keeps writing folders. An
  agent with its own Notion access can create a page under the root, and the
  next sync adopts it like any other edit made in Notion (section 6.4).

---

## 2. What Notion allows — verified 2026-12-03

These facts decided the design. Sources: developers.notion.com reference and
guides, the changelog, and the hosted MCP server's own tool descriptions.

| Fact | Consequence |
|---|---|
| The REST API has **no page-history endpoint**. Reading a page "as of a time" exists only as the hosted MCP tool `notion-view-version`, as far back as the workspace plan keeps history. | The extension talks to `https://mcp.notion.com/mcp`, not `api.notion.com` (N1). |
| REST OAuth needs a client secret. The MCP server uses OAuth 2.0 **with PKCE and no secret**; clients register themselves (`registration_endpoint`, `token_endpoint_auth_method: "none"`). Access tokens last about 8 hours; refresh tokens up to 180 days and **rotate on every refresh**. | A backend-less extension can sign in. Refresh must be single-flight (section 5.2). |
| A page whose parent is a page has **one property: its title**. Custom properties exist only on database rows. | "Meta attributes" on a script page are impossible. The ledger is a database on the root page (N3). |
| `notion-update-page` with `replace_content` rewrites a page body in **one call**. Notion documents no transaction across calls and no conditional write (no `If-Match`). | A version is three calls: body, ledger row, comment. The ledger row is the commit point and the content hash makes a torn write recoverable (section 6.3). |
| `replace_content` **refuses to drop child pages** unless `allow_deleting_content` is true; child pages appear in the body as `<page url="…">Title</page>`. | Run subpages are safe by default. Every body rewrite carries the existing `<page>` tags through (section 6.1). |
| Page-level comments can be created (`notion-create-comment` with `page_id` alone). | Each version gets a comment — the "meta comment". Best-effort, after the commit. |
| Files upload through `notion-create-file-upload` (returns a short-lived `upload_url` for one multipart POST, 20 MiB) and are placed with the returned `markdown_source`. Unattached uploads expire after an hour. | Screenshots are uploaded and attached in the same push (section 7.3). |
| Rate limit: 180 requests/minute per connection (600 on Business/Enterprise), `429` with `Retry-After`. | One request queue per storage, 3 in flight, honouring `Retry-After` (section 5.3). |
| Dynamic client registration is deprecated in the MCP spec (2026-07-28) in favour of Client ID Metadata Documents; Notion supports both today. | Use registration now. Section 13 notes the follow-up. |

**Not verified, and the reason Phase 0 exists:** how faithfully case Markdown
survives a round trip through Notion's block model, the exact text shape of
tool results, whether `notion-view-version` is offered on every plan, and
whether the upload host accepts a request from an extension page.

---

## 3. Decisions

Locked. Do not relitigate mid-flight; Phase 0 is the only place a decision
may change, and only where a row says so.

| # | Decision | Consequence |
|---|---|---|
| N1 | **Transport is the hosted Notion MCP server**, signed in with OAuth + PKCE. | No pasted token, no backend, and page history is readable. The tool surface is written for agents and can change, so every tool call and every result parser lives in one module (`notion-tools.ts`) and the connect step checks the tools it needs are offered. |
| N2 | **A Notion storage is a local working copy plus a sync layer.** `NotionDataStore` wraps an `FsaDataStore` running on an origin-private directory; Notion is pushed to and pulled from around it. | The whole `DataStore` surface — runs, screenshots, console capture, environments, free runs — works on day one with the code that already exists. The panel never waits on Notion to render. Run state cannot be corrupted by someone editing a page. |
| N3 | **The ledger is an inline database on the root page**, one row per version. | Survives any browser, is readable by people, and is the only place version numbers live in Notion. |
| N4 | **A version is identified by a content hash; the ledger row is the commit.** A script page whose hash differs from its newest ledger row holds an *unrecorded edit*. | One rule covers a person editing in Notion, an agent writing a page, and Enloop crashing between two calls. There is no fourth state. |
| N5 | **Unrecorded edits are adopted, never overwritten.** Before any write to a script page, and on every sync, an unrecorded edit becomes the next version. | Nothing a person typed in Notion is lost. An Enloop save that raced one fails with a conflict and the editor reloads. |
| N6 | **Old version text is read from Notion page history, verified against the ledger hash, and cached locally.** | "Versions are page versions" holds literally. A version older than the plan's history window, or whose history no longer matches, is listed as unavailable rather than guessed. |
| N7 | **Run pages are a rendered mirror, pushed live.** The run's state is local; the page is `renderRunReport` output, re-pushed on a short debounce and at finish. | A teammate watches progress in Notion. An edit to a run page is overwritten by the next push, and the page says so. |
| N8 | **Local case id = the script page's id** (32 hex characters, no dashes). | The same case has the same id in every browser, with no mapping table to lose. Valid as an id: it contains no `:`. |
| N9 | **The case body is native Notion blocks**, not one code block — *unless Phase 0 fails its round-trip gate*, in which case the body is a single fenced `markdown` code block. | Native reads and edits like a document, which is why anyone would choose Notion. The fallback is lossless and uglier. One constant decides; nothing else in the plan depends on which. |
| N10 | **Tokens live in `chrome.storage.local`, keyed by storage id.** Never in a case, an environment, an export or a run page. | Consistent with the standing ban on secrets in case data. Removing the storage deletes them. |

---

## 4. Architecture

```
screens ── useReadyStore() ── WorkspaceStore
                                ├── FsaDataStore(folder handle)          kind "fsa"
                                ├── FsaDataStore(OPFS inbox)             kind "opfs"
                                └── NotionDataStore                      kind "notion"
                                      ├── inner: FsaDataStore(OPFS notion/<storageId>/)
                                      └── NotionSync ── NotionTools ── McpClient ── mcp.notion.com
```

### 4.1 What lives where

| Thing | Local working copy | Notion |
|---|---|---|
| Case text, per version | `test-cases/<pageId>/versions/v<n>.md` — a cache | the script page (current) and its page history (older) |
| Version list, hashes, authors | `sync.json` — a cache | **the ledger — authoritative** |
| Archived flag | `meta.json` | a ledger row with `Event = archived` |
| Run state, console capture, screenshot files | `runs/<pageId>/<runId>/…` — **authoritative** | the run page — a mirror |
| Environments, free runs | local only | nothing |

New files in the working copy, both written only by the sync layer:

```
notion/<storageId>/
├── sync.json                               { ledger rows as last read, lastPulledAt }
├── test-cases/<pageId>/notion.json         { url, tail }   (tail: section 6.1)
└── runs/<pageId>/<runId>/notion.json       { pageId, url, pushedHash, dirty }
```

### 4.2 New modules, all in `extension/src/lib/notion/`

| File | Owns |
|---|---|
| `mcp-client.ts` | Connection, OAuth, token storage, the request queue. Knows nothing about Enloop. |
| `notion-tools.ts` | One typed function per MCP tool used, and the parsers for their results. The only file that names a Notion tool. |
| `notion-markdown.ts` | Case Markdown ⇄ Notion page body, normalisation, the hash. Pure functions. |
| `ledger.ts` | Reading, appending and repairing ledger rows. |
| `notion-sync.ts` | Pull, commit, adopt, history backfill, run-page push. |
| `notion-store.ts` | `NotionDataStore implements DataStore`. |

`extension/src/lib/errors.ts` gains `NotionAuthError`, `NotionConflictError`
and `NotionUnavailableError`, each with a `describeError` sentence.

---

## 5. Connection

### 5.1 Manifest

- Add `"identity"` to `permissions` (no install warning).
- No new required host permission. `optional_host_permissions` is already
  `<all_urls>`; the Add-Notion button — a user gesture — calls
  `chrome.permissions.request` for `https://mcp.notion.com/*` plus the upload
  host Phase 0 records.

### 5.2 Sign-in

**As built:** a hand-written client (`mcp-client.ts`), not
`@modelcontextprotocol/sdk`. The panel needs `initialize`, `tools/list` and
`tools/call` over Streamable HTTP and nothing else; the SDK would have
brought a dependency tree and a `zod` bump, so the bump below was not done.
The flow is the one described here either way.

- `redirectUrl` = `chrome.identity.getRedirectURL("notion")`
  (`https://<extension-id>.chromiumapp.org/notion`). The id differs between an
  unpacked build and the store build, which is why the client registers itself
  per install rather than shipping a client id.
- `redirectToAuthorization(url)` → `chrome.identity.launchWebAuthFlow({ url,
  interactive: true })` → take `code` from the returned URL →
  `transport.finishAuth(code)`.
- Stored under `enloop:notion:<storageId>`: client registration, tokens, PKCE
  verifier. One object, one key.
- **Refresh is single-flight.** Refresh tokens rotate, so two panels
  refreshing at once would invalidate each other. Wrap the provider's token
  read-refresh-write in `navigator.locks.request("enloop-notion-token:<id>")`
  and re-read storage inside the lock before refreshing.
- A refresh that fails with `invalid_grant` clears the tokens and marks the
  storage `prompt`; the existing Reconnect button reruns sign-in.

The SDK asks for `zod` ^3.25; `shared` and `extension` are on ^3.23.8. Bump
both and run typecheck before anything else in Phase 1.

### 5.3 The queue

Every tool call goes through one queue per storage: at most 3 in flight; a
`429` or `529` waits `Retry-After` seconds (default 5) and retries, up to 4
times; a `401` refreshes once and retries. Pull requests are low priority,
commits and run pushes are high, so a background sync never delays a save.

### 5.4 Adding a Notion storage

Settings → **Add a Notion page…** → a small form: one field, *"Paste the link
to the page that will hold your cases"*.

1. Request host permission, sign in.
2. `tools/list` — require `notion-fetch`, `notion-create-pages`,
   `notion-update-page`, `notion-create-database`,
   `notion-query-data-sources`, `notion-create-comment`,
   `notion-get-self`. Missing any: fail with the tool's name. Optional, each
   recorded as a capability on the entry: `notion-view-version` (history),
   `notion-create-file-upload` (screenshots).
3. `notion-get-self` → workspace name, user name, user id.
4. `notion-fetch` the root. Not found means not shared with this user: say so.
5. Find the ledger by a `<database …>Enloop versions</database>` tag in the
   root body; otherwise `notion-create-database` under the root with the
   schema in section 6.2.
6. Register the entry, then run a first pull.

`StorageKind` becomes `"fsa" | "opfs" | "notion"`. `StorageEntry` gains:

```ts
notion?: {
  rootPageId: string;
  rootUrl: string;
  ledgerDataSourceUrl: string;      // collection://…
  workspaceName: string;
  userName: string;
  userId: string;
  canReadHistory: boolean;
  canUpload: boolean;
};
```

Registry behaviour for `kind === "notion"`: `getHandle` returns the OPFS
directory `notion/<storageId>`; `permissionOf` is `granted` when tokens are
stored and `prompt` otherwise; `requestAccess` runs sign-in; the same root
page added twice is rejected by `rootPageId`; `syncProjectNames` already skips
non-`fsa` kinds; the label defaults to the root page title.

`removeStorage` for a Notion entry deletes the tokens and the OPFS directory.
The confirm says: *"Enloop forgets this page and clears its copy in this
browser, including run details that were only mirrored to Notion as reports.
Nothing in Notion is deleted."*

---

## 6. Cases and versions

### 6.1 The script page

- **Title** = the case's `# ` heading text. **Body** = everything after that
  line.
- **Tail.** Lines of the fetched body that are a whole `<page …>…</page>`,
  `<database …>…</database>` or `<unknown …/>` tag are not case text: they are
  run subpages and anything else a person dropped in. They are removed before
  parsing and hashing, kept verbatim and in order in `notion.json` as `tail`,
  and appended after the case body on every rewrite.
- **Case text** = `# <title>\n` + `fromNotion(body without tail)`.

`notion-markdown.ts`:

```ts
/** Case Markdown → page body. Drops the title line and the viewer comment. */
export function toNotion(caseMarkdown: string): { title: string; body: string };
/** Fetched page → case Markdown and the tail. Never throws. */
export function fromNotion(title: string, fetchedBody: string): { markdown: string; tail: string[] };
/** SHA-256, hex, first 16 characters, of the normalised case Markdown. */
export function hashCase(markdown: string): Promise<string>;
```

Normalisation, applied inside `fromNotion` and therefore before every hash:
`\r\n` → `\n`; trailing whitespace stripped per line; a trailing `\` that is a
Notion hard break removed; `<p />` → empty line; runs of 3+ newlines → 2;
leading and trailing blank lines removed; exactly one final newline. Phase 0
adds whatever else the round trip shows (escapes of `[`, `<`, `%`).

**The hash is always taken over text read back from Notion**, never over the
text that was sent. Notion normalises what it stores; hashing the sent text
would make every Enloop save look like an unrecorded edit on the next sync.

A page whose text `parseCaseDocument` rejects is not a case. It is listed in
the storage's sync status as *"N pages under the root are not cases"* with
their titles, and otherwise left alone.

### 6.2 The ledger

Database title `Enloop versions`, created under the root:

```sql
CREATE TABLE (
  "Name"      TITLE,                 -- "<case title> · v<version>"
  "Script"    RICH_TEXT,             -- the script page id, 32 hex
  "Version"   RICH_TEXT,             -- "1", "2", …
  "Event"     SELECT('version':blue, 'archived':gray, 'restored':green),
  "Hash"      RICH_TEXT,             -- hashCase of the text read back
  "At"        RICH_TEXT,             -- ISO instant: when the page held this text
                                     -- (text, not DATE: a date property is
                                     -- cut to the minute — section 12)
  "Author"    RICH_TEXT,
  "Source"    SELECT('enloop':blue, 'notion':orange),
  "Comment"   RICH_TEXT,
  "Created"   CREATED_TIME
)
```

- `Source = notion` marks an adopted edit; `enloop` a save from the panel.
- `At` is the instant passed to `notion-view-version` later: the "as of"
  instant of the read-back fetch that produced `Hash`, never the browser
  clock.
- Rows are read with `notion-query-data-sources` in `rows` mode, sorted by
  `Created` ascending, 100 at a time.

**Reading rules**, in `ledger.ts`:

1. Rows of one script, in `Created` order, are its history.
2. Two consecutive `version` rows with the same `Hash` are one version; the
   earlier wins. (Two browsers adopted the same edit.)
3. Two `version` rows with the same `Version` and different hashes: the later
   one is renumbered to the next free number. (Two browsers committed
   different text at once.) **As built** the row is not rewritten: every
   reader applies the same rule to the same rows in creation order, so they
   agree without a write.
4. A case is archived when its newest `archived`/`restored` row is `archived`.

Versions are whole numbers. Minors (`3.1`) come only from mid-run swaps,
which the agent channel drives and a Notion storage does not have.

### 6.3 Commit — `createVersion` and `createTestCase`

One commit at a time per script page (an in-memory lock, like
`FsaDataStore.locked`).

**`createVersion(id, bodyMarkdown)`**

1. Validate: `parseCaseDocument(bodyMarkdown)`. A bad case fails here, before
   any call.
2. **Fetch** the page; compute its hash; read the ledger rows for the script.
3. If the hash differs from the newest ledger row → **adopt** (6.4), then
   throw `NotionConflictError`: *"This case was edited in Notion after you
   opened it. Your text is still in the editor — reload the case, then apply
   your change."* `EditorScreen` keeps the draft on screen when a save throws;
   verify that, and fix it if it clears.
4. If the title changed: `update_properties { title }`.
5. **`replace_content`** with `toNotion(body).body` + blank line + `tail`.
   `allow_async: false`, `allow_deleting_content` never set. One call.
6. **Fetch back.** `fromNotion` → text `T`, hash `H`, instant `At`.
7. **Append the ledger row** — `Version = max + 1`, `Hash = H`, `Source =
   enloop`, `Author = userName`, `Comment = the case's Change note`, or
   *"Edited in Enloop"*. **This is the commit.**
8. Write `versions/v<n>.md` with `T`, update `sync.json`.
9. Comment on the page: `Enloop v<n> — <comment> — <userName>`. Failure is
   swallowed and logged; the version exists either way.

What a failure leaves behind:

| Fails at | State | Recovery |
|---|---|---|
| 1–4 | Nothing changed (4: a new title, old body). | The save throws; the next sync adopts a title-only change if there is one. |
| 5 | Notion applied the rewrite or it did not. | Same as below. |
| 6–7 | The page holds the new text, the ledger does not know. | It is an unrecorded edit. The next sync adopts it as the next version, `Source = notion`. The text is versioned; only the attribution differs. |
| 8–9 | Committed. | The next pull writes the local file; the comment is cosmetic. |

There is no state in which a version is half-written and stays that way.

**`createTestCase(bodyMarkdown, suiteId, importedFrom)`** — `suiteId` set:
throw the suites message. Otherwise `notion-create-pages` under the root with
title and body, `allow_async: false`; then steps 6–9 with `Version = 1`; then
write `meta.json` exactly as `FsaDataStore.createTestCase` does. A crash after
the page is created is an unrecorded *new page*, adopted as v1 on the next
sync.

**`archiveTestCase(id, archived)`** — append an `archived` or `restored` row,
then call the inner store. The page is not moved or trashed.

### 6.4 Pull and adopt

`pull()` — runs after connect, when the Library lists and the last pull is
older than 60 seconds, and on a manual *Sync now* in Settings:

1. Fetch the root → the `<page>` children (script pages). Query the ledger.
2. For each child, 3 at a time: fetch, `fromNotion`, hash.
   - Not a case → note it and skip.
   - Hash equals the newest ledger row → ensure `versions/v<n>.md` exists
     locally with this text.
   - Hash differs, or no row at all → **adopt**: append a row with `Version =
     max + 1` (or `1`), `Source = notion`, `Author` = the last editor from the
     fetch metadata when present, else *"edited in Notion"*, `Comment =
     "Edited in Notion"`, `At` from this fetch; write the local version file;
     post the page comment `Enloop v<n> — recorded an edit made in Notion`.
3. Apply archived flags from the ledger to local `meta.json`.
4. A local case whose page is no longer a child of the root (trashed or
   moved): set `archived: true` locally and report it in the sync status.
   Never delete a local case — its runs are the only copy of their state.
5. Write `sync.json`. If anything changed, call `onChange()`.

Before a run starts and before the editor opens, the one page involved is
refreshed the same way (`refreshCase(id)`, one fetch plus one ledger query),
so a run never freezes text that Notion has already moved past.

A burst of edits by a person lands as however many versions there were syncs
during it — usually one. That is accepted: a version is "what the page said
when Enloop looked".

### 6.5 Reading an older version

`getVersion` / `getVersionSource` / `listVersions`:

- `listVersions` is built from the ledger (via `sync.json`), not from the
  files present, so a fresh browser lists v1–v5 even though it holds only
  v5.md. `VersionSummary` gains `available?: boolean` (absent = true) and
  `author?: string`; the version list in `CaseDetailScreen` dims an
  unavailable row and shows the author.
- A version with a local file is served from it.
- Otherwise, when `canReadHistory`: `notion-view-version(page, At)` →
  `fromNotion` → hash. Equal to the ledger hash → cache as `v<n>.md` and
  serve. Different, or the tool errors → `NotionUnavailableError`: *"Notion no
  longer has this version — the workspace keeps page history for a limited
  time."*
- After a pull, missing versions of each case are backfilled in the
  background at low priority, newest first, so most are cached while history
  still has them.

---

## 7. Runs

### 7.1 The run page

Created under the script page by `createRun`, after the inner store has
created the run:

- **Title:** `Run <startedAt, local, YYYY-MM-DD HH:mm> · v<version> · <status>`
  where status is `in progress`, `passed`, `failed`, … — the title is
  rewritten at finish.
- **Body:**

  ```
  <callout icon="🔁">
  Mirrored from Enloop by <userName>. Edits made here are overwritten.
  </callout>

  <renderRunReport(doc, run, digest)>
  ```

`renderRunReport` is used as it stands. Confirm in Phase 5 that it renders a
run with `finishedAt: null`; if it assumes a finished run, make it say
*"in progress"* there — a change in `shared`, covered by typecheck.

The page id goes in the run's `notion.json`. If creating the page fails, the
run starts anyway with `dirty: true` and no `pageId`; the next push creates
the page.

### 7.2 Pushing

`NotionDataStore` calls the inner store first, always, and returns its result.
Then, for `updateStep`, `updateRun`, `addScreenshot`, `updateScreenshot`,
`removeScreenshot`: mark the run dirty and schedule a push.

- **Debounce** 3 seconds trailing, per run; never two pushes of one run in
  flight; a change during a push schedules exactly one more.
- **Push** = render, compare with `pushedHash`, and if different
  `replace_content` on the run page. Run pages have no children, so there is
  no tail.
- **`finishRun`** flushes immediately: body, then title.
- **Failure never reaches the tester.** A failed push leaves `dirty: true`,
  sets the storage's sync status to an error, and is retried on the next
  change, the next pull, and panel start. A run is never blocked on Notion.
- `appendConsole` does not push; capture reaches the page through the digest
  at finish, under the same `consoleInReport` consent as `report.md`.

### 7.3 Screenshots

Attached at finish, and again whenever a screenshot of a finished run is
edited — not while the run is in progress. During the run the page carries
one line: *"📷 N screenshots — attached when the run finishes."*

At finish, when `canUpload`: for each screenshot, `notion-create-file-upload`
→ POST the rendered PNG to `upload_url` with the returned headers → collect
`markdown_source`. The final body places each as
`<image source="…">caption</image>` under its step, each in its own block.
Uploading and the body push happen in one sequence, well inside the one-hour
attach window.

Re-pushing a finished run re-uploads its screenshots from the local files.
That costs a few uploads on a rare action and removes any need to track
Notion's stable file references.

Without `canUpload`, or when the upload host refuses the request (Phase 0),
the line reads *"📷 N screenshots — kept in the browser that made this run."*

---

## 8. `NotionDataStore`

Every `DataStore` method delegates to `inner`. The ones that do more:

| Method | Around the inner call |
|---|---|
| `listTestCases` | Return inner rows at once; start `pull()` in the background if due. |
| `getTestCase`, `getVersion`, `getVersionSource`, `listVersions` | Section 6.5. |
| `createTestCase`, `createVersion`, `archiveTestCase` | Section 6.3 — Notion first, inner after. The inner store's own `createTestCase`/`createVersion` are **not** called: they would mint their own id and version file. The sync layer writes `versions/v<n>.md` and `meta.json` itself, with `versionFileName` and `caseBookkeepingSchema` from `@tcm/shared`. |
| `createSuite`, `saveSuite` | Throw the suites message. `listSuites` returns `[]`. |
| `createRun` | `refreshCase`, inner, then create the run page (7.1). |
| `updateStep`, `updateRun`, `finishRun`, screenshot writes | Inner, then schedule or flush a push (7.2). |
| `agentPresence` | `null`. `touchHeartbeat` does nothing. Other channel methods delegate; with no presence the panel never calls them. |

Constructor:

```ts
new NotionDataStore(inner: FsaDataStore, tools: NotionTools, entry: StorageEntry, hooks: {
  onChange(): void;                          // a pull changed cases
  onStatus(status: NotionSyncStatus): void;  // syncing, error, notCases, lastPulledAt
});
```

---

## 9. Extension UI

Keep the rule from PLAN-STORAGES 7.3: only `DataStoreProvider`, `LibraryScreen`,
`SettingsScreen`, `ConnectScreen` and the creation screens know storages
exist. No other screen imports anything from `lib/notion/`.

- **`DataStoreProvider`** — mount a `NotionDataStore` for each `notion` entry
  with tokens. Add `addNotionStorage(rootUrl)`. Hold
  `notionStatus: Map<storageId, NotionSyncStatus>`. `onChange` bumps a
  `revision` counter that is a dependency of the `WorkspaceStore` memo, so
  the Library's existing `[store]` effects re-list. Pulls are throttled
  (6.4), so the re-list does not start another.

  The run screen also depends on `store` identity. Check in Phase 2 that a
  revision bump mid-run only reloads the run from the inner store and loses
  nothing typed; if a draft comment is lost, hold `revision` back while any
  run screen is mounted.
- **`SettingsScreen`** — a second button, *Add a Notion page…*, with the form
  from 5.4. A Notion row shows the workspace name where a folder row shows the
  folder name, the last sync time, a *Sync now* button, and *Open in Notion*.
  Replace the "Remote (coming later)" placeholder paragraph — it now
  describes something that exists in another form.
- **`ConnectScreen`** — on first run offer both: *Connect folder…* and
  *Connect a Notion page…*. In the welcome-back list a Notion storage reads
  *"Sign in to Notion again"* rather than talking about folder permission.
- **`LibraryScreen`** — one banner per Notion storage with a sync error, in
  the place degraded-folder banners go, plus the "not cases" note. A small
  *syncing…* mark on the storage band while a pull runs.
- **`CaseDetailScreen`** — *Open in Notion* for a case with a `notion.json`;
  version rows as in 6.5. Reach the URL through a new optional
  `DataStore.getExternalUrl(testCaseId): Promise<string | null>` that
  `FsaDataStore` answers with `null`, so the screen imports nothing new.
- **Creation screens** — a Notion storage is not offered as a suite target.
- **`EnvironmentsScreen`** — its `storage?.kind === "fsa"` check keeps
  working unchanged; confirm nothing else switches on `kind`.

---

## 10. Phases

Each phase compiles and is verified before the next. *Verify* means
`npm run typecheck`, `npm run build`, and the stated checks in the panel.
Phases 0 and 3–5 need a real Notion page that may be written to; ask the user
for one and use nothing else.

### Phase 0 — spike, against the live server

A throwaway script (scratch directory, not committed) using this session's
Notion tools, under a test page the user names. Record the answers in this
file under section 12 before writing product code.

1. **Round trip.** Create a page from `docs/case-format.md`'s complete
   example plus a case with a `### Photo` block, an automated step (fenced
   code), a `# Steps: <group>` section and a Markdown table. Fetch it. Does
   `parseCaseDocument(fromNotion(…))` equal `parseCaseDocument(original)`
   field for field? List every difference and the normalisation that removes
   it.
2. **Hand edit.** Ask the user to change one step in Notion's editor — a new
   line under `Where:`, a reworded expectation. Fetch again. Does it still
   parse, and is the edit there?
3. **N9 gate.** Native blocks stay if (1) is equal after normalisation and
   (2) parses. Otherwise switch to the code-block body and note why.
4. **Fetch shape.** The exact result text for a page: where the title, the
   body, the edit time and the last editor are. Write the parser against it.
5. **History.** `notion-view-version` at the `At` of step 1, after step 2:
   does it return step 1's text exactly? How precise must `At` be — does a
   time one second after the write see the write?
6. **Children.** Create a subpage under the script page. Confirm it appears
   as a `<page>` line, that `replace_content` without it is refused, and that
   with it the subpage survives.
7. **Ledger.** Create the database from 6.2; insert a row; read it back in
   `rows` mode; record the property value shapes.
8. **Upload.** `notion-create-file-upload` for a PNG; record the `upload_url`
   host; POST from an extension page with and without host permission.
9. **Comment.** A page-level comment; how the author is shown.

*Verify:* section 12 is filled in, and N9 is settled in writing.

### Phase 1 — connection

`mcp-client.ts`, the manifest change, the zod bump, a temporary *Test Notion
sign-in* button in Settings that signs in and prints `notion-get-self`.

*Verify:* sign-in completes in an unpacked build; closing and reopening the
panel stays signed in; deleting the stored access token by hand triggers one
refresh and one retry; two panel windows refreshing together both end up
signed in.

### Phase 2 — a read-only Notion storage

`notion-tools.ts`, `notion-markdown.ts`, `ledger.ts` (read side), `pull()`
without adoption, `NotionDataStore` delegating everything, registry kind,
`addNotionStorage`, Settings form. Remove the Phase 1 test button.

*Verify:* add the test page; hand-made case pages appear in the Library
beside a folder's cases; a case opens and runs to a finished report locally;
a page that is not a case is reported, not listed; removing the storage leaves
Notion untouched; a folder-only install behaves exactly as before.

### Phase 3 — versions

Commit (6.3), adopt (6.4), archive, conflict handling, the page comment.

*Verify, each against the ledger table in Notion:*
- New case from the editor → a page, a `v1` row, a comment.
- Edit in the panel → `v2`, `Source = enloop`.
- Edit the page in Notion, press *Sync now* → `v3`, `Source = notion`, the
  editor's name, and the Library shows the new text.
- Edit in Notion, then save a stale editor in the panel → conflict message,
  draft still on screen, the Notion edit recorded as its own version.
- Kill the panel between the body write and the ledger row (a breakpoint) →
  the next sync records the text as a version.
- Create a run subpage by hand under a script, then save a new version → the
  subpage is still there.

### Phase 4 — history

Section 6.5 and the background backfill.

*Verify:* clear the extension's site data, re-add the storage → all versions
listed; opening v1 fetches it from page history and it matches; a version
whose `At` is before the page existed shows the unavailable message rather
than an error screen.

### Phase 5 — run pages

Sections 7.1–7.3.

*Verify:* start a run → the page appears under the script within a few
seconds; pass and fail steps → the page follows within about 5 seconds; finish
→ title and body final, screenshots attached; go offline mid-run → the run
continues and the page catches up when back; edit a caption on a finished run
→ the page updates.

### Phase 6 — UI finish and documentation

Banners, *Open in Notion*, ConnectScreen copy, sync status. `README.md` and
`docs/extension.md`: a Notion section — what appears in Notion, what stays in
the browser, that page history depth is the workspace plan's.
`PRIVACY.md` and `extension/store-listing.md`: the extension can now send case
text, run reports and screenshots to Notion when the user connects a page —
both documents currently say nothing leaves the machine. `CHANGELOG.md`.
PLAN-BACKEND.md D2: note that `notion` is a third storage kind.

*Verify:* every sentence in README about storage is true of the built panel.

---

## 11. Risks

| Risk | Handling |
|---|---|
| The MCP tool surface changes. | One module names tools and parses results; connect checks `tools/list`; a parser that cannot read a result throws `NotionUnavailableError` naming the tool, never a silent empty list. |
| Native-block round trip is lossy. | Phase 0 gate, N9 fallback. |
| Page history window is short on the workspace's plan. | Backfill while it is available; unavailable versions are labelled, and the frozen `case.md` of every local run still holds the text that run used. |
| Two people save at once. | Read-back hash plus ledger rules 2 and 3. The loser's text is a version, not lost. |
| Someone deletes or edits ledger rows. | A script with no rows is adopted again from v1 — numbering restarts for it, and local runs keep the version label they recorded. Stated in the README; not defended against further. |
| Someone trashes the ledger database. | Connect step 5 recreates it on the next pull, with the same consequence. |
| Rate limit during a first pull of a large root. | The queue; cases appear as they arrive; the Library is usable throughout. |
| Dynamic client registration is withdrawn. | Section 13. |

---

## 12. Phase 0 findings

Run 2026-12-09 against the live server, under a private page
"Enloop spike (safe to delete)".

1. **Round trip — passes.** A case with header lines, domains, variables, a
   table, a `### Photo` block, an automated step and a group came back
   parsing field-for-field equal, after `fromNotion` undoes what Notion does
   to the text: consecutive lines joined with `<br />`; a blank line after
   every heading; bare hosts, URLs and emails auto-linked
   (`[a.test](http://a.test)`, `mailto:`); `* _ [ ] <` backslash-escaped;
   inline code and bold spelled `<code>`/`<b>`. Cosmetic leftovers that do not
   affect the parse: the table rule becomes `| --- | --- |` and ` ```js `
   becomes ` ```javascript `. A `<word>` in prose must be sent as `\<word>`.
2. **Hand edit — passes, simulated.** A paragraph break between two field
   lines (what Enter produces in Notion's editor) arrives as a blank line,
   which the grammar would read as the end of a step header. `normaliseCase`
   drops a blank line between two known field lines. Simulated through the
   API, not typed by a person in the editor.
3. **N9: native blocks stay.**
4. **Fetch shape.** JSON: `title`, `url`, `page_last_edited_at`, and `text`
   holding `… as of <ISO instant>:` then `<content>…</content>`. No last
   editor. Child pages and databases are **three lines**
   (`<page url="…">`, title, `</page>`), not one.
5. **History — works.** `notion-view-version` returns
   `{type:"page", properties, content}` or `{type:"unavailable", reason}`.
   Asking for exactly `page_last_edited_at` answered *not found*; a later
   instant answered correctly. So `At` is the read-back fetch's "as of"
   instant, and a reader that gets a miss or a wrong hash retries at
   `At + 2s` and `At + 15s`. `notion-get-version-changes` names who edited
   and through what — used for the author of an adopted edit when offered.
6. **Children — as documented.** `replace_content` without the `<page>` tag
   is refused with a validation error; with it, the subpage survives.
7. **Ledger.** A DATE property is **cut to the minute**
   (`01:27:59.022Z` came back `01:27:00.000Z`), so `At` is RICH_TEXT. The
   database is created as a child database (`inline="false"`), found in the
   root body as a `<database … data-source-url="collection://…">` tag. Rows
   mode returns flat `{ "Version": "1", …, "Created": ISO, "url": … }`.
8. **Upload.** `upload_url` is on `api.notion.com`; the POST returns
   `markdown_source: "file-upload://<id>"`; preflight answers
   `access-control-allow-origin: *`. An `<image source="file-upload://…">`
   placed in a body becomes a stable `notion-file-block://` reference.
9. **Comment.** Page-level comment created; it is authored by the signed-in
   user.

Not exercised here: the OAuth flow from an extension, and a person typing in
Notion's editor. Both need the built panel.

---

## 13. Later

- **Client ID Metadata Document** hosted on the project website, replacing
  dynamic registration before Notion drops it.
- **Suites** as a page with its cases as subpages.
- **Environments on the root page**, so a team shares one set.
- **Importing teammates' finished run pages** into run history, read-only.
- **A skill reference** for authoring straight into a Notion root.
