/**
 * A Notion page as a storage.
 *
 * `createNotionDataStore` returns a `DataStore` that is the local working
 * copy (`FsaDataStore` on browser-private storage) with Notion wrapped
 * around the methods where Notion has a say: cases and their versions are
 * committed to Notion first and cached locally after; runs are local, and
 * mirrored out to a run page. Everything else — environments, free runs,
 * screenshots, console capture — is the inner store, untouched.
 *
 * A proxy rather than fifty forwarding methods: the `DataStore` surface
 * grows, and a method added there should work on a Notion storage the day
 * it is added instead of failing to compile here.
 */
import type { DataStore } from "@tcm/shared";
import type { FsaDataStore } from "../fsa-store.js";
import type { NotionSync } from "./notion-sync.js";

const REFRESH_BUDGET_MS = 4_000;
const NO_SUITES = "Suites are not available in a Notion storage yet.";

/** What a storage that keeps its cases somewhere with an address of its own
 * can add to `DataStore`. */
export interface ExternalLinks {
  getExternalUrl(testCaseId: string): Promise<string | null>;
}

export type NotionDataStore = DataStore & ExternalLinks & { readonly sync: NotionSync };

export function createNotionDataStore(inner: FsaDataStore, sync: NotionSync): NotionDataStore {
  const overrides: Partial<DataStore> & ExternalLinks & { sync: NotionSync } = {
    sync,

    async listTestCases() {
      sync.pullIfDue();
      return inner.listTestCases();
    },
    async listVersions(id) {
      return (await sync.listVersions(id)) ?? inner.listVersions(id);
    },
    async getVersion(id, version) {
      await sync.ensureVersion(id, version);
      return inner.getVersion(id, version);
    },
    async getVersionSource(id, version) {
      await sync.ensureVersion(id, version);
      return inner.getVersionSource(id, version);
    },
    async getRunSource(testCaseId, version, tier) {
      await sync.ensureVersion(testCaseId, version);
      return inner.getRunSource(testCaseId, version, tier);
    },

    async createTestCase(bodyMarkdown, suiteId, importedFrom) {
      if (suiteId) throw new Error(NO_SUITES);
      const id = await sync.createCase(bodyMarkdown, importedFrom);
      return inner.getTestCase(id);
    },
    async createVersion(id, bodyMarkdown) {
      const version = await sync.commitVersion(id, bodyMarkdown);
      return inner.getVersion(id, version);
    },
    async archiveTestCase(id, archived) {
      await sync.recordArchived(id, archived);
      await inner.archiveTestCase(id, archived);
    },

    async listSuites() {
      return [];
    },
    async createSuite() {
      throw new Error(NO_SUITES);
    },
    async saveSuite() {
      throw new Error(NO_SUITES);
    },

    async createRun(testCaseId, version, variableValues, tier, environment) {
      // Never freeze text Notion has already moved past. If the page has a
      // newer version, the run screen re-lists and the tester sees it; this
      // run still starts on the version they pressed Start on.
      // Bounded: a tester who pressed Start is not kept waiting on a slow
      // or absent network — the refresh finishes in the background.
      await Promise.race([
        sync.refreshCase(testCaseId),
        new Promise((resolve) => setTimeout(resolve, REFRESH_BUDGET_MS)),
      ]);
      const run = await inner.createRun(testCaseId, version, variableValues, tier, environment);
      sync.touchRun(testCaseId, run.id, true);
      return run;
    },
    async updateStep(testCaseId, runId, stepId, patch) {
      const run = await inner.updateStep(testCaseId, runId, stepId, patch);
      sync.touchRun(testCaseId, runId);
      return run;
    },
    async updateRun(testCaseId, runId, patch) {
      const run = await inner.updateRun(testCaseId, runId, patch);
      sync.touchRun(testCaseId, runId);
      return run;
    },
    async finishRun(testCaseId, runId, status) {
      const run = await inner.finishRun(testCaseId, runId, status);
      sync.touchRun(testCaseId, runId, true);
      return run;
    },
    async addScreenshot(testCaseId, runId, input) {
      const result = await inner.addScreenshot(testCaseId, runId, input);
      sync.touchRun(testCaseId, runId);
      return result;
    },
    async updateScreenshot(testCaseId, runId, id, patch) {
      const run = await inner.updateScreenshot(testCaseId, runId, id, patch);
      sync.touchRun(testCaseId, runId);
      return run;
    },
    async removeScreenshot(testCaseId, runId, id) {
      const run = await inner.removeScreenshot(testCaseId, runId, id);
      sync.touchRun(testCaseId, runId);
      return run;
    },

    // Nobody watches a Notion page the way a session watches a folder.
    async agentPresence() {
      return null;
    },
    async touchHeartbeat() {},

    getExternalUrl(testCaseId) {
      return sync.externalUrl(testCaseId);
    },
  };

  return new Proxy(inner as unknown as NotionDataStore, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return Reflect.get(overrides, prop) as unknown;
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
