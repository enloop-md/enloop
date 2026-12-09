import { useState } from "react";
import { AddNotionForm } from "../../components/AddNotionForm.js";
import { CaptureToggles } from "../../components/CaptureToggles.js";
import { Header } from "../../components/Header.js";
import { ScreenshotToggle } from "../../components/ScreenshotToggle.js";
import { useWorkspace } from "../store/DataStoreProvider.js";
import type { NotionSyncStatus } from "../../lib/notion/notion-sync.js";
import { useCaptureSettings } from "../useCapture.js";
import { useScreenshotPrefs } from "../useScreenshotPrefs.js";
import { getBuildInfo } from "../../lib/build-info.js";
import { relativeTime } from "../../lib/time.js";

export function SettingsScreen({
  onBack,
  onEnvironments,
}: {
  onBack: () => void;
  onEnvironments: (storageId: string) => void;
}) {
  const {
    storages,
    addStorage,
    addNotionStorage,
    notionStatus,
    syncNotion,
    removeStorage,
    renameStorage,
    reconnect,
  } = useWorkspace();
  const build = getBuildInfo();

  return (
    <div className="flex h-full flex-col">
      <Header title="Settings" onBack={onBack} />
      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase text-slate-400">
            Storages ({storages.length})
          </h2>
          <p className="text-xs text-slate-400">
            Every connected storage is live at once — the Library lists them all and lets you
            filter. A folder inside an app repo keeps its cases with the code; Enloop writes a{" "}
            <code>.gitignore</code> so run history stays local. A Notion page keeps its cases
            where the team already reads: one subpage per case, one per run.
          </p>
          {storages.map((storage) => (
            <StorageRow
              key={storage.id}
              storage={storage}
              onRename={(label) => void renameStorage(storage.id, label)}
              onReconnect={() => void reconnect(storage.id)}
              onRemove={() => void removeStorage(storage.id)}
              onEnvironments={() => onEnvironments(storage.id)}
              notion={
                storage.kind === "notion"
                  ? {
                      url: storage.notion?.rootUrl ?? null,
                      status: notionStatus[storage.id] ?? null,
                      onSync: () => void syncNotion(storage.id),
                    }
                  : null
              }
            />
          ))}
          <button
            onClick={() => void addStorage()}
            className="w-full rounded bg-slate-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700"
          >
            Add a folder…
          </button>
          <AddNotionForm onAdd={addNotionStorage} />
        </section>

        <CaptureSection />

        <ScreenshotSection />

        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase text-slate-400">About</h2>
          <dl className="rounded border border-slate-200 p-3 text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-slate-500">Enloop</dt>
              <dd className="font-medium text-slate-800">v{build.version}</dd>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <dt className="text-slate-500">Built</dt>
              {/* The field to check after reloading at chrome://extensions:
                  relative for the glance, exact on hover for when it matters. */}
              <dd className="font-medium text-slate-800" title={build.builtAt}>
                {relativeTime(build.builtAt) || build.builtAt}
              </dd>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <dt className="text-slate-500">Case grammar</dt>
              <dd className="font-mono text-xs text-slate-600">{build.formatVersion}</dd>
            </div>
          </dl>
          <p className="text-xs text-slate-400">
            After rebuilding, reload the extension at <code>chrome://extensions</code> and reopen
            this panel — if <em>Built</em> has not changed, the reload did not take.
          </p>
        </section>
      </div>
    </div>
  );
}

/**
 * What the page says about itself, kept with the run.
 *
 * The same two checkboxes stand in front of every run, which is where they are
 * actually decided; this is where they can be read about. Off by default,
 * because console output can contain tokens and customer data and runs are
 * written to a folder people commit.
 */
function CaptureSection() {
  const capture = useCaptureSettings();

  return (
    <section className="space-y-2">
      <h2 className="text-xs font-semibold uppercase text-slate-400">Capture during runs</h2>
      <CaptureToggles
        settings={capture.settings}
        wrapper={capture.wrapper}
        onChange={capture.set}
        className="rounded border border-slate-200 p-3 text-sm"
      />
    </section>
  );
}

function ScreenshotSection() {
  const [prefs, setPrefs] = useScreenshotPrefs();
  return (
    <section className="space-y-2">
      <h2 className="text-xs font-semibold uppercase text-slate-400">Screenshots during runs</h2>
      <ScreenshotToggle
        prefs={prefs}
        onChange={setPrefs}
        className="rounded border border-slate-200 p-3 text-sm"
      />
    </section>
  );
}

/**
 * One connected folder. The folder name sits under the label because Chrome
 * reports a name and never a path — with two directories both called
 * `test-cases`, the name is the only thing that tells them apart.
 *
 * That name lives in the folder's `project.json`, so renaming here edits the
 * file rather than a preference: the folder keeps its name on the next
 * machine, and for whoever clones the repo.
 */
function StorageRow({
  storage,
  onRename,
  onReconnect,
  onRemove,
  onEnvironments,
  notion,
}: {
  storage: { id: string; label: string; folderName: string; permission: string };
  onRename: (label: string) => void;
  onReconnect: () => void;
  onRemove: () => void;
  onEnvironments: () => void;
  /** Set for a Notion storage: its page, its sync state, and Sync now. */
  notion: { url: string | null; status: NotionSyncStatus | null; onSync: () => void } | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(storage.label);
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="rounded border border-slate-200 p-3 text-sm">
      {editing ? (
        <div className="flex gap-2">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
            className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
          />
          <button
            onClick={() => {
              onRename(draft);
              setEditing(false);
            }}
            className="rounded bg-slate-800 px-2 py-1 text-xs text-white"
          >
            Save
          </button>
        </div>
      ) : (
        <div className="flex items-baseline gap-2">
          <span className="flex-1 truncate font-medium text-slate-800">{storage.label}</span>
          {storage.permission !== "granted" && (
            <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">
              {notion
                ? "signed out"
                : storage.permission === "missing"
                  ? "not found"
                  : "needs permission"}
            </span>
          )}
        </div>
      )}
      {editing && !notion && (
        <p className="mt-1 text-[11px] text-slate-400">
          Written to <span className="font-mono">project.json</span> in the folder, so the name
          travels with the repo.
        </p>
      )}
      {notion ? (
        <div className="mt-0.5 space-y-0.5 text-[11px] text-slate-400">
          <p>
            Notion · {storage.folderName}
            {notion.status?.syncing
              ? " · syncing…"
              : notion.status?.lastPulledAt
                ? ` · synced ${relativeTime(notion.status.lastPulledAt)}`
                : ""}
          </p>
          {notion.status?.error && <p className="text-red-700">{notion.status.error}</p>}
          {notion.status && notion.status.notCases.length > 0 && (
            <p>
              {notion.status.notCases.length} page
              {notion.status.notCases.length === 1 ? "" : "s"} under it{" "}
              {notion.status.notCases.length === 1 ? "is not a case" : "are not cases"} and{" "}
              {notion.status.notCases.length === 1 ? "is" : "are"} left alone:{" "}
              {notion.status.notCases.map((n) => n.title || "Untitled").join(", ")}
            </p>
          )}
        </div>
      ) : (
        <p className="mt-0.5 font-mono text-[11px] text-slate-400">{storage.folderName}/</p>
      )}

      <div className="mt-2 flex flex-wrap gap-2">
        {storage.permission !== "granted" && (
          <button
            onClick={onReconnect}
            className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
          >
            {notion ? "Sign in to Notion again" : "Reconnect"}
          </button>
        )}
        {notion && storage.permission === "granted" && (
          <button
            onClick={notion.onSync}
            disabled={notion.status?.syncing}
            className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
          >
            Sync now
          </button>
        )}
        {notion?.url && (
          <a
            href={notion.url}
            target="_blank"
            rel="noreferrer"
            className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
          >
            Open in Notion
          </a>
        )}
        <button
          onClick={() => {
            // Re-seed from the current name: a folder that named itself
            // since this row mounted must not be renamed back by a stale
            // draft.
            setDraft(storage.label);
            setEditing((e) => !e);
          }}
          className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
        >
          Rename
        </button>
        {/* Environments belong to the folder, like everything else in it —
            a repo's staging URL travels with the repo's cases. */}
        {storage.permission === "granted" && (
          <button
            onClick={onEnvironments}
            className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
          >
            Environments
          </button>
        )}
        {confirming ? (
          <>
            <button
              onClick={onRemove}
              className="rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100"
            >
              Forget it
            </button>
            <button
              onClick={() => setConfirming(false)}
              className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600"
            >
              Cancel
            </button>
            <p className="w-full text-[11px] text-slate-500">
              {notion
                ? "Enloop forgets this page and clears its copy in this browser, including run details that were only mirrored to Notion as reports. Nothing in Notion is deleted."
                : "Enloop forgets this folder. Nothing inside it is deleted."}
            </p>
          </>
        ) : (
          <button
            onClick={() => setConfirming(true)}
            className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
          >
            Remove
          </button>
        )}
      </div>
    </div>
  );
}
