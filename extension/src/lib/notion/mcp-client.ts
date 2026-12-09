/**
 * The connection to Notion's hosted MCP server: sign-in, tokens, and one
 * JSON-RPC request queue per storage. Knows nothing about Enloop's data —
 * `notion-tools.ts` is the only caller.
 *
 * Hand-written rather than the MCP SDK: the panel needs `initialize`,
 * `tools/list` and `tools/call` over Streamable HTTP and nothing else, and
 * the SDK would bring a dependency tree and a `zod` major the rest of the
 * workspace is not on.
 *
 * Sign-in is OAuth 2.0 with PKCE and no client secret. The extension
 * registers itself with the server the first time (the redirect address
 * contains the extension id, which differs between an unpacked build and the
 * store build, so a client id cannot be shipped).
 *
 * Tokens live in `chrome.storage.local` under one key per storage and never
 * anywhere a case, an export or a run page could carry them.
 */
import { NotionAuthError, NotionUnavailableError } from "../errors.js";

export const NOTION_MCP_URL = "https://mcp.notion.com/mcp";
/** Origins the panel asks for when a Notion page is connected: the MCP
 * server, and the host screenshots are uploaded to. */
export const NOTION_ORIGINS = ["https://mcp.notion.com/*", "https://api.notion.com/*"];

const PROTOCOL_VERSION = "2025-06-18";
const MAX_IN_FLIGHT = 3;
const MAX_RETRIES = 4;
const REQUEST_TIMEOUT_MS = 90_000;

interface AuthServer {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

interface StoredAuth {
  clientId: string;
  redirectUri: string;
  tokenEndpoint: string;
  resource: string;
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms after which the access token is treated as expired. */
  expiresAt: number;
}

const authKey = (storageId: string) => `enloop:notion:${storageId}`;

async function readAuth(storageId: string): Promise<StoredAuth | null> {
  const key = authKey(storageId);
  const found = await chrome.storage.local.get(key);
  return (found[key] as StoredAuth | undefined) ?? null;
}

async function writeAuth(storageId: string, auth: StoredAuth): Promise<void> {
  await chrome.storage.local.set({ [authKey(storageId)]: auth });
}

/** True when this storage has been signed in and not since signed out. */
export async function hasNotionAuth(storageId: string): Promise<boolean> {
  return (await readAuth(storageId)) !== null;
}

export async function clearNotionAuth(storageId: string): Promise<void> {
  await chrome.storage.local.remove(authKey(storageId));
}

/** Moves a sign-in made under a temporary key (before the storage had an
 * id) to the storage's own key. */
export async function moveNotionAuth(fromId: string, toId: string): Promise<void> {
  const auth = await readAuth(fromId);
  if (!auth) return;
  await writeAuth(toId, auth);
  await clearNotionAuth(fromId);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(byteLength: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new NotionAuthError(`Notion sign-in failed (${response.status}). ${detail}`.trim());
  }
  return (await response.json()) as T;
}

function tokenFields(
  body: { access_token?: string; refresh_token?: string; expires_in?: number },
  previousRefresh: string | null,
): Pick<StoredAuth, "accessToken" | "refreshToken" | "expiresAt"> {
  if (!body.access_token) throw new NotionAuthError("Notion sign-in returned no access token.");
  const lifetime = typeof body.expires_in === "number" ? body.expires_in : 3600;
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? previousRefresh,
    // A minute early, so a request never leaves with a token about to lapse.
    expiresAt: Date.now() + Math.max(60, lifetime - 60) * 1000,
  };
}

/**
 * Interactive sign-in. Must be called from a user gesture: it asks Chrome
 * for the Notion origins and opens Notion's consent window.
 */
export async function signInToNotion(storageId: string): Promise<void> {
  const granted = await chrome.permissions.request({ origins: NOTION_ORIGINS });
  if (!granted) {
    throw new NotionAuthError("Enloop needs access to notion.com to connect a Notion page.");
  }

  const origin = new URL(NOTION_MCP_URL).origin;
  const server = await fetchJson<AuthServer>(`${origin}/.well-known/oauth-authorization-server`);
  let resource = NOTION_MCP_URL;
  try {
    const meta = await fetchJson<{ resource?: string }>(
      `${origin}/.well-known/oauth-protected-resource/mcp`,
    );
    if (meta.resource) resource = meta.resource;
  } catch {
    // The resource parameter is advisory; the MCP address itself is a valid one.
  }

  const redirectUri = chrome.identity.getRedirectURL("notion");
  const previous = await readAuth(storageId);
  let clientId = previous?.redirectUri === redirectUri ? previous.clientId : "";
  if (!clientId) {
    if (!server.registration_endpoint) {
      throw new NotionAuthError("Notion no longer accepts self-registered clients.");
    }
    const registered = await fetchJson<{ client_id: string }>(server.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Enloop",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    clientId = registered.client_id;
  }

  const verifier = randomToken(48);
  const challenge = base64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const state = randomToken(16);
  const authorize = new URL(server.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource,
  }).toString();

  let returned: string | undefined;
  try {
    returned = await chrome.identity.launchWebAuthFlow({ url: authorize.toString(), interactive: true });
  } catch (e) {
    throw new NotionAuthError(
      `Notion sign-in was not completed. ${e instanceof Error ? e.message : ""}`.trim(),
    );
  }
  if (!returned) throw new NotionAuthError("Notion sign-in was not completed.");
  const params = new URL(returned).searchParams;
  if (params.get("error")) {
    throw new NotionAuthError(
      `Notion refused the sign-in: ${params.get("error_description") ?? params.get("error")}.`,
    );
  }
  const code = params.get("code");
  if (!code || params.get("state") !== state) {
    throw new NotionAuthError("Notion sign-in returned an unexpected answer. Try again.");
  }

  const tokens = await fetchJson<{ access_token?: string; refresh_token?: string; expires_in?: number }>(
    server.token_endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }),
    },
  );
  await writeAuth(storageId, {
    clientId,
    redirectUri,
    tokenEndpoint: server.token_endpoint,
    resource,
    ...tokenFields(tokens, null),
  });
}

/**
 * A valid access token, refreshing when the stored one has lapsed (or when
 * `rejected` names a token the server just refused).
 *
 * Refresh tokens rotate: two panels refreshing at once would each spend the
 * other's. So the read-refresh-write happens under a cross-context lock, and
 * storage is re-read inside it — whoever waited finds the winner's tokens.
 */
async function accessToken(storageId: string, rejected?: string): Promise<string> {
  const fresh = (auth: StoredAuth) => auth.accessToken !== rejected && auth.expiresAt > Date.now();
  const before = await readAuth(storageId);
  if (!before) throw new NotionAuthError("Not signed in to Notion. Reconnect this storage.");
  if (fresh(before)) return before.accessToken;

  return navigator.locks.request(`enloop-notion-token:${storageId}`, async () => {
    const auth = await readAuth(storageId);
    if (!auth) throw new NotionAuthError("Not signed in to Notion. Reconnect this storage.");
    if (fresh(auth)) return auth.accessToken;
    if (!auth.refreshToken) {
      await clearNotionAuth(storageId);
      throw new NotionAuthError("The Notion sign-in has expired. Reconnect this storage.");
    }
    const response = await fetch(auth.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: auth.refreshToken,
        client_id: auth.clientId,
        resource: auth.resource,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 400 || response.status === 401) {
      // `invalid_grant`: the refresh token is spent or revoked. Nothing but
      // a new sign-in fixes that.
      await clearNotionAuth(storageId);
      throw new NotionAuthError("The Notion sign-in has expired. Reconnect this storage.");
    }
    if (!response.ok) {
      throw new NotionUnavailableError(`Notion did not renew the sign-in (${response.status}).`);
    }
    const next = { ...auth, ...tokenFields(await response.json(), auth.refreshToken) };
    await writeAuth(storageId, next);
    return next.accessToken;
  });
}

export type Priority = "high" | "low";

interface Job {
  run: () => Promise<void>;
}

/** What a tool call hands back: the text of its first text block. */
export class ToolError extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class McpClient {
  private sessionId: string | null = null;
  private initializing: Promise<void> | null = null;
  private nextId = 1;
  private inFlight = 0;
  private readonly high: Job[] = [];
  private readonly low: Job[] = [];

  constructor(private readonly storageId: string) {}

  async listTools(): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const result = (await this.request("tools/list", cursor ? { cursor } : {}, "high")) as {
        tools?: Array<{ name: string }>;
        nextCursor?: string;
      };
      for (const tool of result.tools ?? []) names.push(tool.name);
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  }

  /** Calls a tool and returns the text it answered with. A tool-level
   * failure (`isError`) throws `ToolError` carrying that text. */
  async callTool(name: string, args: Record<string, unknown>, priority: Priority = "high"): Promise<string> {
    const result = (await this.request("tools/call", { name, arguments: args }, priority)) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    if (result.isError) throw new ToolError(text || `Notion's ${name} tool failed.`);
    return text;
  }

  private request(method: string, params: unknown, priority: Priority): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const job: Job = {
        run: async () => {
          try {
            resolve(await this.send(method, params));
          } catch (e) {
            reject(e);
          }
        },
      };
      (priority === "high" ? this.high : this.low).push(job);
      this.pump();
    });
  }

  private pump(): void {
    while (this.inFlight < MAX_IN_FLIGHT) {
      const job = this.high.shift() ?? this.low.shift();
      if (!job) return;
      this.inFlight++;
      void job.run().finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionId !== null) return;
    this.initializing ??= (async () => {
      try {
        const { response } = await this.post(
          {
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "initialize",
            params: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: "Enloop", version: chrome.runtime.getManifest().version },
            },
          },
          null,
        );
        // A server may run without sessions; "" then means "initialised".
        this.sessionId = response.headers.get("mcp-session-id") ?? "";
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, this.sessionId);
      } finally {
        this.initializing = null;
      }
    })();
    await this.initializing;
  }

  private async send(method: string, params: unknown): Promise<unknown> {
    let lostSession = false;
    for (let attempt = 0; ; attempt++) {
      await this.ensureSession();
      const id = this.nextId++;
      try {
        const { message } = await this.post({ jsonrpc: "2.0", id, method, params }, this.sessionId);
        if (!message) throw new NotionUnavailableError("Notion answered with nothing.");
        if (message.error) {
          throw new NotionUnavailableError(`Notion: ${message.error.message ?? "request failed"}`);
        }
        return message.result;
      } catch (e) {
        if (e instanceof SessionLost && !lostSession) {
          lostSession = true;
          this.sessionId = null;
          continue;
        }
        if (e instanceof Throttled && attempt < MAX_RETRIES) {
          await sleep(e.waitMs);
          continue;
        }
        if (e instanceof SessionLost || e instanceof Throttled) {
          throw new NotionUnavailableError("Notion is not answering right now. Try again in a minute.");
        }
        throw e;
      }
    }
  }

  /** One HTTP exchange. Handles the token (one refresh on a 401) and reads
   * the answer whether it comes as JSON or as an event stream. */
  private async post(
    body: { id?: number; [key: string]: unknown },
    sessionId: string | null,
  ): Promise<{ response: Response; message: RpcMessage | null }> {
    let token = await accessToken(this.storageId);
    for (let authAttempt = 0; ; authAttempt++) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      if (sessionId !== null) headers["mcp-protocol-version"] = PROTOCOL_VERSION;
      if (sessionId) headers["mcp-session-id"] = sessionId;

      let response: Response;
      try {
        response = await fetch(NOTION_MCP_URL, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (e) {
        throw new NotionUnavailableError(
          `Could not reach Notion. ${e instanceof Error ? e.message : ""}`.trim(),
        );
      }

      if (response.status === 401 && authAttempt === 0) {
        token = await accessToken(this.storageId, token);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new NotionAuthError("Notion refused the sign-in. Reconnect this storage.");
      }
      if (response.status === 404 && sessionId) throw new SessionLost();
      if (response.status === 429 || response.status === 529 || response.status === 503) {
        const seconds = Number(response.headers.get("retry-after"));
        throw new Throttled((Number.isFinite(seconds) && seconds > 0 ? seconds : 5) * 1000);
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new NotionUnavailableError(`Notion answered ${response.status}. ${detail}`.trim());
      }
      if (body.id === undefined) return { response, message: null };
      return { response, message: await readRpcMessage(response, body.id) };
    }
  }
}

interface RpcMessage {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

class SessionLost extends Error {}
class Throttled extends Error {
  constructor(readonly waitMs: number) {
    super("throttled");
  }
}

async function readRpcMessage(response: Response, id: number): Promise<RpcMessage | null> {
  const type = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (!type.includes("text/event-stream")) {
    return text ? (JSON.parse(text) as RpcMessage) : null;
  }
  // Server-sent events: blank-line separated, the payload on `data:` lines.
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const message = JSON.parse(data) as RpcMessage;
      if (message.id === id) return message;
    } catch {
      // A keep-alive or a partial event; not the answer.
    }
  }
  return null;
}
