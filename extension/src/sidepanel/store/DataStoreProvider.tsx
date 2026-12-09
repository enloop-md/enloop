import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  DataStore,
  EnvironmentsFile,
  FreeRun,
  SuiteSummary,
  TestCaseMeta,
} from "@tcm/shared";
import { joinId } from "@tcm/shared";
import { describeError, NotionAuthError, NotionUnavailableError } from "../../lib/errors.js";
import { FsaDataStore } from "../../lib/fsa-store.js";
import { McpClient, hasNotionAuth } from "../../lib/notion/mcp-client.js";
import { createNotionDataStore, type NotionDataStore } from "../../lib/notion/notion-store.js";
import { NotionSync, type NotionSyncStatus } from "../../lib/notion/notion-sync.js";
import { NotionTools } from "../../lib/notion/notion-tools.js";
import {
  addFsaStorage,
  addNotionStorage as connectNotionPage,
  getHandle,
  listStorages,
  migrateLegacyStorage,
  permissionOf,
  removeStorage as forgetStorage,
  renameStorage as relabelStorage,
  ensureInboxStorage,
  requestAccess,
  syncProjectNames,
  type StorageStatus,
} from "../../lib/storage-registry.js";
import { WorkspaceStore, type DegradedStorage } from "../../lib/workspace-store.js";

/**
 * Mounts every connected storage and hands the screens one store over all of
 * them.
 *
 * The panel no longer gates on permission. A `FileSystemDirectoryHandle`
 * lapses whenever Chrome restarts, and it does so *per handle* — with several
 * connected, "everything is blocked until you re-grant" would mean one stale
 * folder hiding three working ones. So a storage at `prompt` is registered but
 * not mounted: it shows up in the Library with a Reconnect button and
 * contributes no cases until it is granted. The Connect screen is now only for
 * the case of having no storages at all.
 */

type WorkspaceState =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "ready" }
  | { status: "error"; message: string };

interface DataStoreContextValue {
  store: WorkspaceStore | null;
  state: WorkspaceState;
  storages: StorageStatus[];
  degraded: DegradedStorage[];
  defaultStorageId: string | null;
  setDefaultStorageId: (id: string) => void;
  addStorage: () => Promise<void>;
  /** Connects a Notion page as a storage. Throws with a sentence to show
   * beside the form; the caller keeps what was typed. */
  addNotionStorage: (rootUrl: string) => Promise<void>;
  /** Sync state of each mounted Notion storage, by storage id. */
  notionStatus: Record<string, NotionSyncStatus>;
  /** Pulls a Notion storage now, whatever the throttle says. */
  syncNotion: (id: string) => Promise<void>;
  removeStorage: (id: string) => Promise<void>;
  renameStorage: (id: string, label: string) => Promise<void>;
  reconnect: (id: string) => Promise<void>;
  refresh: () => Promise<void>;
  /** A case file dropped on the panel. With a store, it goes to the default
   * storage; with none, the browser's own storage is created for it, so the
   * drop works before anything is connected. Returns the case's id. */
  /** Lands a dropped file as a case marked imported, under its file name. */
  importCase: (markdown: string, fileName: string) => Promise<string>;
}

const DataStoreContext = createContext<DataStoreContextValue | null>(null);

const DEFAULT_STORAGE_KEY = "enloop:default-storage";

/** How often the open panel marks itself alive in each connected folder's
 * `agent/heartbeat.json`. The serve skill treats 5 minutes of silence as
 * "the extension was closed" — comfortably more than a panel remount, which
 * happens on every click into the page under test. */
const HEARTBEAT_INTERVAL_MS = 20_000;

export function DataStoreProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WorkspaceState>({ status: "loading" });
  const [storages, setStorages] = useState<StorageStatus[]>([]);
  const [degraded, setDegraded] = useState<DegradedStorage[]>([]);
  const [stores, setStores] = useState<Map<string, DataStore>>(new Map());
  const [defaultStorageId, setDefaultId] = useState<string | null>(null);
  const [notionStatus, setNotionStatus] = useState<Record<string, NotionSyncStatus>>({});
  // Bumped when a Notion pull changed cases: it is a dependency of the
  // workspace store below, so every screen that lists on `[store]` re-lists.
  const [revision, setRevision] = useState(0);
  // A Notion store holds timers and an in-flight queue; it must outlive a
  // `refresh()`, which otherwise rebuilds every store from scratch.
  const notionStores = useRef(new Map<string, NotionDataStore>());

  /** Re-reads the registry and rebuilds the mounted children. Called on boot
   * and after anything that changes what is connected. */
  const refresh = useCallback(async () => {
    // Before anything is listed: bring each folder's label in line with the
    // `project.json` inside it, so four repos that all keep their cases in
    // an `enloop.md/` are four names here rather than four identical rows.
    await syncProjectNames();
    const entries = await listStorages();
    if (entries.length === 0) {
      setStorages([]);
      setStores(new Map());
      setState({ status: "empty" });
      return;
    }

    const statuses: StorageStatus[] = [];
    const mounted = new Map<string, DataStore>();
    for (const entry of entries) {
      const handle = await getHandle(entry.id);
      const permission = await permissionOf(entry.id);
      if (entry.kind === "notion" && entry.notion) {
        statuses.push({ ...entry, permission, folderName: entry.notion.workspaceName });
        if (!handle || permission !== "granted") {
          notionStores.current.delete(entry.id);
          continue;
        }
        let notion = notionStores.current.get(entry.id);
        if (!notion) {
          const id = entry.id;
          const sync = new NotionSync(handle, new NotionTools(new McpClient(id)), entry.notion, {
            onChange: () => setRevision((n) => n + 1),
            onStatus: (status) => {
              setNotionStatus((all) => ({ ...all, [id]: status }));
              // A sign-in that ended mid-session clears its own tokens; pick
              // that up so the storage reads "signed out", not just "error".
              if (status.error) {
                void hasNotionAuth(id).then((signedIn) => {
                  if (!signedIn && notionStores.current.has(id)) void refresh();
                });
              }
            },
          });
          notion = createNotionDataStore(new FsaDataStore(handle), sync);
          notionStores.current.set(id, notion);
        }
        mounted.set(entry.id, notion);
        continue;
      }
      statuses.push({ ...entry, permission, folderName: handle?.name ?? "—" });
      if (handle && permission === "granted") mounted.set(entry.id, new FsaDataStore(handle));
    }
    for (const id of [...notionStores.current.keys()]) {
      if (!entries.some((e) => e.id === id)) notionStores.current.delete(id);
    }

    setStorages(statuses);
    setStores(mounted);
    setState({ status: "ready" });
  }, []);

  useEffect(() => {
    (async () => {
      await migrateLegacyStorage();
      const saved = localStorage.getItem(DEFAULT_STORAGE_KEY);
      if (saved) setDefaultId(saved);
      await refresh();
    })().catch((e) => setState({ status: "error", message: describeError(e) }));
  }, [refresh]);

  const store = useMemo(() => {
    if (stores.size === 0) return null;
    return new WorkspaceStore(stores, setDegraded, defaultStorageId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision` is the point: see above.
  }, [stores, defaultStorageId, revision]);

  // "The panel is open" is a fact only the panel can state, and the agent
  // session watching a data folder kills the scripts it spawned once this
  // goes quiet. Touched at panel level rather than per screen so a server
  // started from a run survives the tester browsing the Library. Only
  // folders that already have an `agent/` dir are touched (the store
  // self-gates), so unused folders see no 20-second write churn.
  useEffect(() => {
    if (!store) return;
    void store.touchHeartbeat();
    const timer = setInterval(() => void store.touchHeartbeat(), HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [store]);

  const setDefaultStorageId = useCallback((id: string) => {
    localStorage.setItem(DEFAULT_STORAGE_KEY, id);
    setDefaultId(id);
  }, []);

  const addStorage = useCallback(async () => {
    try {
      const entry = await addFsaStorage();
      setDefaultStorageId(entry.id);
      await refresh();
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setState({ status: "error", message: describeError(e) });
    }
  }, [refresh, setDefaultStorageId]);

  const addNotionStorage = useCallback(
    async (rootUrl: string) => {
      const entry = await connectNotionPage(rootUrl);
      setDefaultStorageId(entry.id);
      await refresh();
    },
    [refresh, setDefaultStorageId],
  );

  const syncNotion = useCallback(async (id: string) => {
    // The failure is already in `notionStatus`; nothing to add here.
    await notionStores.current.get(id)?.sync.pull().catch(() => undefined);
  }, []);

  const importCase = useCallback(
    async (markdown: string, fileName: string): Promise<string> => {
      if (store) return (await store.createTestCase(markdown, undefined, fileName)).id;
      const entry = await ensureInboxStorage();
      const handle = await getHandle(entry.id);
      if (!handle) throw new Error("This browser's own storage is not available here.");
      const meta = await new FsaDataStore(handle).createTestCase(markdown, undefined, fileName);
      setDefaultStorageId(entry.id);
      await refresh();
      return joinId(entry.id, meta.id);
    },
    [store, refresh, setDefaultStorageId],
  );

  const removeStorage = useCallback(
    async (id: string) => {
      await forgetStorage(id);
      await refresh();
    },
    [refresh],
  );

  const renameStorage = useCallback(
    async (id: string, label: string) => {
      await relabelStorage(id, label);
      await refresh();
    },
    [refresh],
  );

  const reconnect = useCallback(
    async (id: string) => {
      try {
        await requestAccess(id);
      } catch (e) {
        // A Notion sign-in that was closed or refused is an answer, not a
        // crash: say so on the storage's row.
        if (!(e instanceof NotionAuthError || e instanceof NotionUnavailableError)) throw e;
        setNotionStatus((all) => ({
          ...all,
          [id]: { syncing: false, error: describeError(e), notCases: [], missing: [], lastPulledAt: null },
        }));
      } finally {
        // Re-read either way: a refused prompt should still update the row.
        await refresh();
      }
    },
    [refresh],
  );

  return (
    <DataStoreContext.Provider
      value={{
        store,
        state,
        storages,
        degraded,
        defaultStorageId,
        setDefaultStorageId,
        addStorage,
        addNotionStorage,
        notionStatus,
        syncNotion,
        removeStorage,
        renameStorage,
        reconnect,
        refresh,
        importCase,
      }}
    >
      {children}
    </DataStoreContext.Provider>
  );
}

export function useDataStore(): DataStoreContextValue {
  const ctx = useContext(DataStoreContext);
  if (!ctx) throw new Error("useDataStore must be used within DataStoreProvider");
  return ctx;
}

/** For screens only ever rendered once at least one storage is mounted. */
export function useReadyStore(): DataStore {
  const { store } = useDataStore();
  if (!store) throw new Error("useReadyStore called before a storage was connected");
  return store;
}

/**
 * For the handful of screens that must know storages exist: the Library
 * (grouping and filtering), Settings (managing them), and the three creation
 * screens (choosing where a new thing lands). Nothing else should import this.
 */
export interface WorkspaceValue {
  storages: StorageStatus[];
  degraded: DegradedStorage[];
  defaultStorageId: string | null;
  setDefaultStorageId: (id: string) => void;
  addStorage: () => Promise<void>;
  addNotionStorage: (rootUrl: string) => Promise<void>;
  notionStatus: Record<string, NotionSyncStatus>;
  syncNotion: (id: string) => Promise<void>;
  removeStorage: (id: string) => Promise<void>;
  renameStorage: (id: string, label: string) => Promise<void>;
  reconnect: (id: string) => Promise<void>;
  createTestCaseIn: (storageId: string, body: string, suiteId?: string) => Promise<TestCaseMeta>;
  createSuiteIn: (storageId: string, body: string) => Promise<SuiteSummary>;
  createFreeRunIn: (storageId: string, title: string) => Promise<FreeRun>;
  getEnvironmentsIn: (storageId: string) => Promise<EnvironmentsFile>;
  saveEnvironmentsIn: (storageId: string, file: EnvironmentsFile) => Promise<void>;
}

export function useWorkspace(): WorkspaceValue {
  const ctx = useDataStore();
  const store = ctx.store;
  return {
    storages: ctx.storages,
    degraded: ctx.degraded,
    defaultStorageId: ctx.defaultStorageId,
    setDefaultStorageId: ctx.setDefaultStorageId,
    addStorage: ctx.addStorage,
    addNotionStorage: ctx.addNotionStorage,
    notionStatus: ctx.notionStatus,
    syncNotion: ctx.syncNotion,
    removeStorage: ctx.removeStorage,
    renameStorage: ctx.renameStorage,
    reconnect: ctx.reconnect,
    createTestCaseIn: (storageId, body, suiteId) => {
      if (!store) throw new Error("No storage connected");
      return store.createTestCaseIn(storageId, body, suiteId);
    },
    createSuiteIn: (storageId, body) => {
      if (!store) throw new Error("No storage connected");
      return store.createSuiteIn(storageId, body);
    },
    createFreeRunIn: (storageId, title) => {
      if (!store) throw new Error("No storage connected");
      return store.createFreeRunIn(storageId, title);
    },
    getEnvironmentsIn: (storageId) => {
      if (!store) throw new Error("No storage connected");
      return store.getEnvironmentsIn(storageId);
    },
    saveEnvironmentsIn: (storageId, file) => {
      if (!store) throw new Error("No storage connected");
      return store.saveEnvironmentsIn(storageId, file);
    },
  };
}
