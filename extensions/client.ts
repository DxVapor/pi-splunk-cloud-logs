/**
 * Splunk Cloud REST API client.
 *
 * Wraps the Splunk REST API with typed helpers for:
 *   - Running search jobs (async, with polling)
 *   - One-shot / export searches (synchronous)
 *   - Listing indexes
 *   - Listing recent jobs
 *
 * All methods accept an AbortSignal for cancellation support.
 */

import {
  AuthConfig,
  SplunkCredentials,
  getCredentials,
  invalidateOAuthToken,
} from "./auth.js";

// ---------------------------------------------------------------------------
// Config & types
// ---------------------------------------------------------------------------

export interface SplunkConfig {
  host: string;
  port: number;
  auth: AuthConfig;
  /** If true, skip TLS certificate verification (NOT recommended for prod). */
  insecure?: boolean;
}

export interface SearchJobOptions {
  query: string;
  earliestTime?: string;
  latestTime?: string;
  maxResults?: number;
  /** Splunk app context, defaults to "search". */
  app?: string;
}

export interface SearchResult {
  preview: boolean;
  offset: number;
  lastrow: boolean;
  results: Record<string, string>[];
  highlighted: Record<string, unknown>;
}

export interface JobStatus {
  sid: string;
  isDone: boolean;
  dispatchState: string;
  doneProgress: number;
  resultCount: number;
  scanCount: number;
  eventCount: number;
  runDuration: number;
  messages: Array<{ type: string; text: string }>;
}

export interface SplunkIndex {
  name: string;
  currentDBSizeMB: number;
  totalEventCount: number;
  minTime: string;
  maxTime: string;
  dataType: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function baseUrl(cfg: SplunkConfig): string {
  return `https://${cfg.host}:${cfg.port}`;
}

async function splunkFetch(
  cfg: SplunkConfig,
  path: string,
  init: RequestInit,
  creds: SplunkCredentials
): Promise<Response> {
  const url = `${baseUrl(cfg)}${path}`;
  const headers: Record<string, string> = {
    Authorization: `${creds.scheme} ${creds.token}`,
    ...(init.headers as Record<string, string>),
  };

  return fetch(url, { ...init, headers });
}

/**
 * Perform a request, retrying once with a refreshed token on 401.
 */
async function request(
  cfg: SplunkConfig,
  path: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<Response> {
  let creds = await getCredentials(cfg.host, cfg.port, cfg.auth, signal);
  let resp = await splunkFetch(cfg, path, { ...init, signal }, creds);

  if (resp.status === 401 && cfg.auth.kind === "oauth") {
    invalidateOAuthToken();
    creds = await getCredentials(cfg.host, cfg.port, cfg.auth, signal);
    resp = await splunkFetch(cfg, path, { ...init, signal }, creds);
  }

  return resp;
}

/** Throw a descriptive error for non-OK responses. */
async function assertOk(resp: Response): Promise<void> {
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Splunk API error (${resp.status} ${resp.statusText}): ${body}`);
  }
}

/** Normalise a SPL query: must start with "search" or a generating command. */
function normaliseSpl(query: string): string {
  const trimmed = query.trim();
  if (trimmed.startsWith("search ") || trimmed.startsWith("|")) return trimmed;
  return `search ${trimmed}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Test connectivity and auth by hitting the server info endpoint.
 */
export async function testConnection(
  cfg: SplunkConfig,
  signal?: AbortSignal
): Promise<{ version: string; build: string; serverName: string }> {
  const resp = await request(
    cfg,
    "/services/server/info?output_mode=json",
    { method: "GET" },
    signal
  );
  await assertOk(resp);
  const data = (await resp.json()) as {
    entry: Array<{ content: { version: string; build: string; serverName: string } }>;
  };
  const content = data.entry?.[0]?.content ?? {};
  return {
    version: content.version ?? "unknown",
    build: content.build ?? "unknown",
    serverName: content.serverName ?? cfg.host,
  };
}

/**
 * List all accessible indexes.
 */
export async function listIndexes(
  cfg: SplunkConfig,
  signal?: AbortSignal
): Promise<SplunkIndex[]> {
  const resp = await request(
    cfg,
    "/services/data/indexes?output_mode=json&count=0",
    { method: "GET" },
    signal
  );
  await assertOk(resp);

  const data = (await resp.json()) as {
    entry: Array<{
      name: string;
      content: {
        currentDBSizeMB: number;
        totalEventCount: number;
        minTime: string;
        maxTime: string;
        datatype: string;
      };
    }>;
  };

  return (data.entry ?? []).map((e) => ({
    name: e.name,
    currentDBSizeMB: e.content.currentDBSizeMB ?? 0,
    totalEventCount: e.content.totalEventCount ?? 0,
    minTime: e.content.minTime ?? "",
    maxTime: e.content.maxTime ?? "",
    dataType: e.content.datatype ?? "event",
  }));
}

/**
 * Create an async search job and return the SID.
 */
export async function createSearchJob(
  cfg: SplunkConfig,
  opts: SearchJobOptions,
  signal?: AbortSignal
): Promise<string> {
  const body = new URLSearchParams({
    search: normaliseSpl(opts.query),
    output_mode: "json",
    ...(opts.earliestTime ? { earliest_time: opts.earliestTime } : {}),
    ...(opts.latestTime ? { latest_time: opts.latestTime } : {}),
  });

  const app = opts.app ?? "search";
  const resp = await request(
    cfg,
    `/servicesNS/nobody/${app}/search/jobs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
    signal
  );
  await assertOk(resp);

  const data = (await resp.json()) as { sid: string };
  return data.sid;
}

/**
 * Poll a search job until it is done, returning the final status.
 * Respects the AbortSignal for cancellation.
 */
export async function waitForJob(
  cfg: SplunkConfig,
  sid: string,
  signal?: AbortSignal,
  onProgress?: (status: JobStatus) => void,
  pollIntervalMs = 1500
): Promise<JobStatus> {
  while (true) {
    if (signal?.aborted) throw new Error("Search cancelled.");

    const resp = await request(
      cfg,
      `/services/search/jobs/${encodeURIComponent(sid)}?output_mode=json`,
      { method: "GET" },
      signal
    );
    await assertOk(resp);

    const data = (await resp.json()) as {
      entry: Array<{
        content: {
          isDone: boolean;
          dispatchState: string;
          doneProgress: number;
          resultCount: number;
          scanCount: number;
          eventCount: number;
          runDuration: number;
          messages?: Array<{ type: string; text: string }>;
        };
      }>;
    };

    const content = data.entry?.[0]?.content ?? {};
    const status: JobStatus = {
      sid,
      isDone: content.isDone ?? false,
      dispatchState: content.dispatchState ?? "UNKNOWN",
      doneProgress: content.doneProgress ?? 0,
      resultCount: content.resultCount ?? 0,
      scanCount: content.scanCount ?? 0,
      eventCount: content.eventCount ?? 0,
      runDuration: content.runDuration ?? 0,
      messages: content.messages ?? [],
    };

    onProgress?.(status);

    if (status.isDone) return status;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, pollIntervalMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("Search cancelled."));
      });
    });
  }
}

/**
 * Fetch results for a completed search job.
 */
export async function getJobResults(
  cfg: SplunkConfig,
  sid: string,
  maxResults = 100,
  signal?: AbortSignal
): Promise<SearchResult> {
  const params = new URLSearchParams({
    output_mode: "json",
    count: String(maxResults),
    offset: "0",
  });

  const resp = await request(
    cfg,
    `/services/search/jobs/${encodeURIComponent(sid)}/results?${params}`,
    { method: "GET" },
    signal
  );
  await assertOk(resp);

  return resp.json() as Promise<SearchResult>;
}

/**
 * Run a one-shot search (synchronous export). Suitable for quick queries.
 * Returns results as a parsed JSON array.
 */
export async function oneshotSearch(
  cfg: SplunkConfig,
  opts: SearchJobOptions,
  signal?: AbortSignal
): Promise<Record<string, string>[]> {
  const body = new URLSearchParams({
    search: normaliseSpl(opts.query),
    output_mode: "json",
    count: String(opts.maxResults ?? 100),
    ...(opts.earliestTime ? { earliest_time: opts.earliestTime } : {}),
    ...(opts.latestTime ? { latest_time: opts.latestTime } : {}),
  });

  const app = opts.app ?? "search";
  const resp = await request(
    cfg,
    `/servicesNS/nobody/${app}/search/jobs/export`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
    signal
  );
  await assertOk(resp);

  // The export endpoint returns newline-delimited JSON objects.
  const text = await resp.text();
  const results: Record<string, string>[] = [];

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        result?: Record<string, string>;
        preview?: boolean;
      };
      if (obj.result && !obj.preview) {
        results.push(obj.result);
      }
    } catch {
      // Skip malformed lines
    }
  }

  return results;
}

/**
 * List recent search jobs visible to the current user.
 */
export async function listJobs(
  cfg: SplunkConfig,
  count = 20,
  signal?: AbortSignal
): Promise<Array<{ sid: string; search: string; dispatchState: string; runDuration: number; resultCount: number }>> {
  const resp = await request(
    cfg,
    `/services/search/jobs?output_mode=json&count=${count}`,
    { method: "GET" },
    signal
  );
  await assertOk(resp);

  const data = (await resp.json()) as {
    entry: Array<{
      name: string;
      content: {
        search: string;
        dispatchState: string;
        runDuration: number;
        resultCount: number;
      };
    }>;
  };

  return (data.entry ?? []).map((e) => ({
    sid: e.name,
    search: e.content.search ?? "",
    dispatchState: e.content.dispatchState ?? "UNKNOWN",
    runDuration: e.content.runDuration ?? 0,
    resultCount: e.content.resultCount ?? 0,
  }));
}
