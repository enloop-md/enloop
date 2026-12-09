/**
 * One typed function per Notion MCP tool Enloop uses, and the parsers for
 * what they answer. The only file that names a Notion tool or knows the
 * shape of a tool result — the tool surface is written for agents and can
 * change, so when it does, this is the one place that moves.
 *
 * Result shapes were recorded against the live server on 2026-12-09
 * (PLAN-NOTION section 12). A result that cannot be read throws
 * `NotionUnavailableError` naming the tool; nothing here returns a silent
 * empty answer for a result it did not understand.
 */
import { NotionUnavailableError } from "../errors.js";
import { McpClient, ToolError, type Priority } from "./mcp-client.js";

/** Tools a Notion storage cannot work without. */
const REQUIRED = [
  "fetch",
  "create-pages",
  "update-page",
  "create-database",
  "query-data-sources",
  "create-comment",
  "get-self",
] as const;
/** Tools that add something when offered: page history, who edited, uploads. */
const OPTIONAL = ["view-version", "get-version-changes", "create-file-upload"] as const;
type ToolKey = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number];

export const LEDGER_TITLE = "Enloop versions";
const LEDGER_SCHEMA =
  `CREATE TABLE ("Name" TITLE, "Script" RICH_TEXT, "Version" RICH_TEXT, ` +
  `"Event" SELECT('version':blue, 'archived':gray, 'restored':green), "Hash" RICH_TEXT, ` +
  `"At" RICH_TEXT, "Author" RICH_TEXT, "Source" SELECT('enloop':blue, 'notion':orange), ` +
  `"Comment" RICH_TEXT, "Created" CREATED_TIME)`;

export interface NotionSelf {
  workspaceName: string;
  userName: string;
  userId: string;
}

export interface ChildRef {
  id: string;
  url: string;
  title: string;
}

export interface FetchedPage {
  id: string;
  url: string;
  title: string;
  /** The page body in Notion's Markdown dialect, child tags included. */
  body: string;
  /** The instant the server read the page — what a ledger row stores as `At`. */
  asOf: string;
  childPages: ChildRef[];
  /** `collection://…` of a child database titled "Enloop versions", if any. */
  ledgerDataSourceUrl: string | null;
}

/** A ledger row exactly as Notion returns it: every property a string. */
export type RawRow = Record<string, string>;

/** The 32 hex characters of a Notion id, from an id or any Notion URL. */
export function notionId(idOrUrl: string): string | null {
  const path = idOrUrl.split(/[?#]/)[0].replace(/-/g, "");
  const match = /([0-9a-f]{32})\/?$/i.exec(path);
  return match ? match[1].toLowerCase() : null;
}

function parseJson(tool: string, text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the error below.
  }
  throw new NotionUnavailableError(
    `Notion's ${tool} tool answered in a form this version of Enloop cannot read.`,
  );
}

const CHILD_PAGE_RE = /<page\b[^>]*\burl="([^"]+)"[^>]*>\s*([\s\S]*?)\s*<\/page>/g;
const CHILD_DATABASE_RE = /<database\b([^>]*)>\s*([\s\S]*?)\s*<\/database>/g;

export class NotionTools {
  private names = new Map<ToolKey, string>();

  constructor(private readonly client: McpClient) {}

  /** Reads the server's tool list. Throws naming the first required tool
   * that is missing. Must run once before any other method. */
  async connect(): Promise<{ canReadHistory: boolean; canUpload: boolean }> {
    const offered = new Set(await this.client.listTools());
    this.names = new Map();
    for (const key of [...REQUIRED, ...OPTIONAL]) {
      const name = [`notion-${key}`, key].find((candidate) => offered.has(candidate));
      if (name) this.names.set(key, name);
    }
    for (const key of REQUIRED) {
      if (!this.names.has(key)) {
        throw new NotionUnavailableError(
          `Notion does not offer the “${key}” tool to this connection, and Enloop needs it.`,
        );
      }
    }
    return { canReadHistory: this.names.has("view-version"), canUpload: this.names.has("create-file-upload") };
  }

  has(key: ToolKey): boolean {
    return this.names.has(key);
  }

  private async call(key: ToolKey, args: Record<string, unknown>, priority: Priority): Promise<string> {
    if (this.names.size === 0) await this.connect();
    const name = this.names.get(key);
    if (!name) throw new NotionUnavailableError(`Notion does not offer the “${key}” tool.`);
    try {
      return await this.client.callTool(name, args, priority);
    } catch (e) {
      if (e instanceof ToolError) throw new NotionUnavailableError(`Notion: ${toolMessage(e.message)}`);
      throw e;
    }
  }

  async getSelf(): Promise<NotionSelf> {
    const data = parseJson("get-self", await this.call("get-self", {}, "high"));
    const workspace = (data.workspace ?? {}) as { name?: string };
    const user = (data.user ?? {}) as { id?: string; name?: string };
    return {
      workspaceName: workspace.name ?? "Notion",
      userName: user.name ?? "",
      userId: user.id ?? "",
    };
  }

  async fetchPage(idOrUrl: string, priority: Priority = "high"): Promise<FetchedPage> {
    const data = parseJson("fetch", await this.call("fetch", { id: idOrUrl }, priority));
    const text = typeof data.text === "string" ? data.text : "";
    const start = text.indexOf("<content>");
    const end = text.lastIndexOf("</content>");
    const url = typeof data.url === "string" ? data.url.split("?")[0] : "";
    const id = notionId(url) ?? notionId(idOrUrl);
    if (start < 0 || end < start || !id) {
      throw new NotionUnavailableError(
        "That Notion address is not a page Enloop can read. Check the link, and that the page is shared with you.",
      );
    }
    const body = text.slice(start + "<content>".length, end).replace(/^\n/, "").replace(/\n$/, "");
    const asOf =
      /as of (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(text.slice(0, start))?.[1] ??
      (typeof data.page_last_edited_at === "string" ? data.page_last_edited_at : new Date().toISOString());

    const childPages: ChildRef[] = [];
    for (const match of body.matchAll(CHILD_PAGE_RE)) {
      const childId = notionId(match[1]);
      if (childId) childPages.push({ id: childId, url: match[1], title: match[2].trim() });
    }
    let ledgerDataSourceUrl: string | null = null;
    for (const match of body.matchAll(CHILD_DATABASE_RE)) {
      const source = /data-source-url="([^"]+)"/.exec(match[1])?.[1];
      if (source && match[2].trim() === LEDGER_TITLE) ledgerDataSourceUrl = source;
    }
    return {
      id,
      url,
      title: typeof data.title === "string" ? data.title : "",
      body,
      asOf,
      childPages,
      ledgerDataSourceUrl,
    };
  }

  /** Creates a page under `parentPageId`; returns its id and address. */
  async createPage(parentPageId: string, title: string, body: string): Promise<{ id: string; url: string }> {
    const data = parseJson(
      "create-pages",
      await this.call(
        "create-pages",
        {
          parent: { type: "page_id", page_id: parentPageId },
          pages: [{ properties: { title }, content: body }],
          allow_async: false,
        },
        "high",
      ),
    );
    const page = (Array.isArray(data.pages) ? data.pages[0] : null) as { id?: string; url?: string } | null;
    const id = page?.id ? notionId(page.id) : null;
    if (!id) throw new NotionUnavailableError("Notion did not say which page it created.");
    return { id, url: (page?.url ?? "").split("?")[0] };
  }

  /** Rewrites a page body in one call. Never allowed to delete child pages:
   * the caller passes them back in `body`, and Notion refuses otherwise. */
  async replaceContent(pageId: string, body: string): Promise<void> {
    await this.call(
      "update-page",
      { page_id: pageId, command: "replace_content", new_str: body, allow_async: false },
      "high",
    );
  }

  async setTitle(pageId: string, title: string): Promise<void> {
    await this.call(
      "update-page",
      { page_id: pageId, command: "update_properties", properties: { title }, allow_async: false },
      "high",
    );
  }

  async comment(pageId: string, text: string): Promise<void> {
    await this.call("create-comment", { page_id: pageId, markdown: text }, "low");
  }

  /** Creates the version ledger under the root page; returns its
   * `collection://` address. */
  async createLedger(rootPageId: string): Promise<string> {
    const text = await this.call(
      "create-database",
      { parent: { type: "page_id", page_id: rootPageId }, title: LEDGER_TITLE, schema: LEDGER_SCHEMA },
      "high",
    );
    const source = /collection:\/\/[0-9a-f-]{32,36}/i.exec(text)?.[0];
    if (!source) throw new NotionUnavailableError("Notion created the versions table but did not return its address.");
    return source;
  }

  async addLedgerRow(dataSourceUrl: string, properties: RawRow): Promise<void> {
    await this.call(
      "create-pages",
      {
        parent: { type: "data_source_id", data_source_id: dataSourceUrl.replace("collection://", "") },
        pages: [{ properties }],
        allow_async: false,
      },
      "high",
    );
  }

  /**
   * Every ledger row, oldest first — or only one script's, with `scriptId`.
   * Rows mode returns at most 100 and has no cursor, so later pages are
   * asked for by creation time and de-duplicated on the row's address.
   */
  async queryLedger(dataSourceUrl: string, scriptId: string | null, priority: Priority): Promise<RawRow[]> {
    const rows: RawRow[] = [];
    const seen = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 200; page++) {
      const filters: unknown[] = [];
      if (scriptId) {
        filters.push({
          type: "property",
          property: "Script",
          propertyType: "text",
          operator: "string_is",
          value: { type: "exact", value: scriptId },
        });
      }
      if (after) {
        filters.push({
          type: "property",
          property: "Created",
          propertyType: "created_time",
          operator: "date_is_on_or_after",
          value: { type: "exact", value: after },
        });
      }
      const data = parseJson(
        "query-data-sources",
        await this.call(
          "query-data-sources",
          {
            data: {
              mode: "rows",
              data_source_url: dataSourceUrl,
              sort: [{ property: "Created", direction: "ascending" }],
              limit: 100,
              ...(filters.length ? { filter: { type: "group", operator: "and", filters } } : {}),
            },
          },
          priority,
        ),
      );
      const batch = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
      let added = 0;
      for (const item of batch) {
        const row: RawRow = {};
        for (const [key, value] of Object.entries(item)) {
          if (value !== null && value !== undefined) row[key] = String(value);
        }
        const key = row.url ?? JSON.stringify(row);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
        added++;
      }
      if (batch.length < 100 || added === 0) break;
      after = rows[rows.length - 1].Created ?? null;
      if (!after) break;
    }
    return rows;
  }

  /** The page as it was at `time`, or `null` when Notion has no version
   * there (too old for the workspace's plan, or before the page existed). */
  async viewVersion(pageId: string, time: string, priority: Priority): Promise<{ title: string; body: string } | null> {
    if (!this.names.has("view-version") && this.names.size > 0) return null;
    let text: string;
    try {
      text = await this.call("view-version", { page: pageId, time }, priority);
    } catch (e) {
      if (e instanceof NotionUnavailableError) return null;
      throw e;
    }
    const data = parseJson("view-version", text);
    if (data.type !== "page" || typeof data.content !== "string") return null;
    const properties = (data.properties ?? {}) as { title?: string };
    return { title: properties.title ?? "", body: data.content };
  }

  /** Names of the people who edited the page after `since`. Empty when the
   * tool is not offered or says nothing — attribution is best-effort. */
  async editorsSince(pageId: string, since: string | null): Promise<string[]> {
    if (!this.names.has("get-version-changes")) return [];
    try {
      const args: Record<string, unknown> = { page: pageId };
      if (since) args.start_time = since;
      const data = parseJson("get-version-changes", await this.call("get-version-changes", args, "low"));
      const authors = Array.isArray(data.authors) ? (data.authors as Array<{ name?: string }>) : [];
      return authors.map((a) => a.name ?? "").filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Uploads one file and returns the `file-upload://…` source to place in a
   * page body. The bytes go straight to Notion's upload address, not
   * through the MCP connection.
   */
  async uploadFile(filename: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const ticket = parseJson(
      "create-file-upload",
      await this.call("create-file-upload", { filename }, "high"),
    ) as {
      upload_url?: string;
      upload_headers?: Record<string, string>;
      upload_form_field?: string;
    };
    if (!ticket.upload_url) throw new NotionUnavailableError("Notion did not return an upload address.");
    const form = new FormData();
    form.append(
      ticket.upload_form_field ?? "file",
      new Blob([new Uint8Array(bytes).buffer], { type: contentType }),
      filename,
    );
    const response = await fetch(ticket.upload_url, {
      method: "POST",
      headers: ticket.upload_headers ?? {},
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new NotionUnavailableError(`Notion refused the upload (${response.status}).`);
    const done = (await response.json()) as { markdown_source?: string };
    if (!done.markdown_source) throw new NotionUnavailableError("Notion did not confirm the upload.");
    return done.markdown_source;
  }
}

/** A tool failure's text is usually JSON with a `message`; show that. */
function toolMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: string };
    if (parsed.message) return parsed.message.split("\n")[0];
  } catch {
    // Not JSON — show it as it came.
  }
  return text.split("\n")[0].slice(0, 300);
}
