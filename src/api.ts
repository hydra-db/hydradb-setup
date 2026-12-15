/**
 * The few HydraDB API calls the setup tool makes, over plain fetch. Endpoints
 * and shapes follow the TypeScript SDK (billing-ref/ts-sdk, API-Version 2):
 *
 *   GET  /databases                         list (key check)
 *   GET  /databases/status?database=        data.infra.ready_for_ingestion
 *   POST /context/ingest   (multipart)      type=memory, database, collection, memories=[…]
 *   GET  /context/status?database=&collection=&ids=   data.statuses[0].indexing_status
 *   POST /query            (JSON)           data.chunks
 *   POST /cli/keys         (JSON)           a per-folder key, with the CLI login key
 *   DELETE /cli/keys/{id}                   revoke one of those, or the login key
 *
 * Every response is an envelope: read `data`, errors in `error.code`.
 */

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type ApiError = {
  status: number;
  code?: string;
  message: string;
  /** Plain-language explanation for a person. */
  explain: string;
};

export type ApiResult<T> = { ok: true; status: number; data: T } | { ok: false; error: ApiError };

export const USER_AGENT = "hydradb-cli/0.1.0";

export class HydraApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchFn: FetchFn = fetch,
    private readonly extraHeaders: Record<string, string> = {},
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "API-Version": "2",
      "User-Agent": USER_AGENT,
      ...this.extraHeaders,
      ...extra,
    };
  }

  async request<T>(method: string, path: string, opts: { query?: Record<string, string>; json?: unknown; form?: Record<string, string> } = {}): Promise<ApiResult<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    let body: BodyInit | undefined;
    const headers = this.headers();
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    } else if (opts.form) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(opts.form)) fd.append(k, v);
      body = fd;
    }
    let res: Response;
    try {
      res = await this.fetchFn(url.toString(), { method, headers, body, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      return { ok: false, error: { status: 0, message: String((err as Error).message || err), explain: "Could not reach HydraDB. Check your network (and any proxy or firewall that blocks api.hydradb.com)." } };
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) return { ok: false, error: explainError(res.status, parsed, text) };
    const env = parsed as { data?: T } | null;
    return { ok: true, status: res.status, data: (env && typeof env === "object" && "data" in env ? env.data : parsed) as T };
  }

  /** A key of its own for one project folder, made with the CLI login key (POST /cli/keys). */
  createProjectKey(folder: string, device: string) {
    return this.request<{ api_key_id?: string; full_api_key?: string; label?: string; created_at?: string; workspace_id?: string }>("POST", "/cli/keys", {
      json: { folder, device },
    });
  }

  /** Revoke a project key this login made, or the login key itself (DELETE /cli/keys/{id}). */
  revokeKey(apiKeyId: string) {
    return this.request<unknown>("DELETE", `/cli/keys/${encodeURIComponent(apiKeyId)}`);
  }

  listDatabases() {
    return this.request<unknown>("GET", "/databases");
  }

  databaseStatus(database: string) {
    return this.request<{ database?: string; infra?: { ready_for_ingestion?: boolean } }>("GET", "/databases/status", { query: { database } });
  }

  ingestMemory(database: string, collection: string, memory: { id: string; text: string }) {
    return this.request<{ results?: { id?: string; source_id?: string }[] }>("POST", "/context/ingest", {
      form: {
        type: "memory",
        database,
        collection,
        upsert: "true",
        memories: JSON.stringify([{ id: memory.id, text: memory.text, infer: false }]),
      },
    });
  }

  contextStatus(database: string, collection: string, id: string) {
    return this.request<{ statuses?: { indexing_status?: string; error_code?: string; error_message?: string }[] }>("GET", "/context/status", {
      query: { database, collection, ids: id },
    });
  }

  query(database: string, collection: string, query: string) {
    return this.request<{ chunks?: unknown[] }>("POST", "/query", {
      json: { database, collection, query, type: "memory", query_by: "hybrid", mode: "fast" },
    });
  }
}

/** Turn an error response into words a person (or their agent) can act on. */
export function explainError(status: number, body: unknown, raw = ""): ApiError {
  const b = (body ?? {}) as { error?: { code?: string; message?: string } | string; detail?: unknown; message?: string; code?: string };
  const errObj = typeof b.error === "object" && b.error ? b.error : undefined;
  const code = errObj?.code ?? b.code;
  const message = errObj?.message ?? (typeof b.error === "string" ? b.error : undefined) ?? b.message ?? (raw.slice(0, 300) || `HTTP ${status}`);
  let explain: string;
  if (status === 401) explain = "The API key was refused. It may have been revoked: run `npx -y @hydradb/cli@latest login` again.";
  else if (status === 403) explain = "This key is not allowed to do that in this workspace (for example a read-only member's key).";
  else if (status === 402 && code === "PLAN_LIMITED")
    explain = "Your workspace is in limited mode (the starter credit is used up or has expired): reads still work, new memories and uploads don't. Upgrade at https://dashboard.hydradb.com/billing.";
  else if (status === 402 && code === "DAILY_READ_LIMIT")
    explain = "Your workspace used today's searches. They reset at midnight UTC, or upgrade at https://dashboard.hydradb.com/billing.";
  else if (status === 402 && code === "DAILY_LIMIT")
    explain = "Your workspace hit a daily limit of the starter credit. It resets at midnight UTC, or upgrade at https://dashboard.hydradb.com/billing.";
  else if (status === 402) explain = "Your plan does not allow this right now. See https://dashboard.hydradb.com/billing.";
  else if (status === 404) explain = "Not found: the database name may be wrong, or it was deleted. Check it on https://dashboard.hydradb.com/databases.";
  else if (status === 429) explain = "Too many requests right now. Wait a minute and try again.";
  else if (status >= 500) explain = "HydraDB had a problem on its side. Try again in a minute.";
  else explain = message;
  return { status, code, message, explain };
}
