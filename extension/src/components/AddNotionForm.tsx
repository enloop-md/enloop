import { useState } from "react";
import { describeError } from "../lib/errors.js";

/**
 * "Connect a Notion page": a button that opens to one field — the link to
 * the page that will hold the cases. Submitting asks Chrome for notion.com,
 * opens Notion's own sign-in window, and connects the page.
 *
 * A failure is shown under the field and the link stays typed: the usual
 * causes (a page not shared with the signed-in account, a closed sign-in
 * window) are fixed outside this form and then retried.
 */
export function AddNotionForm({
  onAdd,
  label = "Add a Notion page…",
  className = "w-full rounded border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50",
}: {
  onAdd: (rootUrl: string) => Promise<void>;
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className={className}>
        {label}
      </button>
    );
  }

  const submit = async () => {
    if (!url.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(url);
      setOpen(false);
      setUrl("");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded border border-slate-200 p-3 text-left text-sm">
      <label className="block text-xs text-slate-600">
        Paste the link to the Notion page that will hold your cases
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
          placeholder="https://www.notion.so/…"
          autoFocus
          className="mt-1 w-full rounded border border-slate-300 px-2 py-1 font-mono text-xs"
        />
      </label>
      <p className="text-[11px] text-slate-400">
        Each case becomes a subpage of that page and each run a subpage of its case. Enloop adds
        one table to the page, “Enloop versions”. Case text, run reports and screenshots are sent
        to Notion; a copy of the cases and all run details stay in this browser.
      </p>
      {error && <p className="text-xs text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button
          onClick={() => void submit()}
          disabled={busy || !url.trim()}
          className="rounded bg-slate-800 px-3 py-1 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
        >
          {busy ? "Connecting…" : "Sign in to Notion and connect"}
        </button>
        <button
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
          disabled={busy}
          className="rounded border border-slate-300 px-3 py-1 text-xs text-slate-600"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
