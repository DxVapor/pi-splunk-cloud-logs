/**
 * Pi extension tools for Splunk Cloud.
 *
 * Registers:
 *   - splunk_search        Run async SPL search (with progress polling)
 *   - splunk_oneshot       Synchronous SPL search (faster for quick queries)
 *   - splunk_list_indexes  List accessible Splunk indexes
 *   - splunk_list_jobs     List recent search jobs
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
  createSearchJob,
  getJobResults,
  listIndexes,
  listJobs,
  oneshotSearch,
  SplunkConfig,
  waitForJob,
} from "./client.js";

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtResults(rows: Record<string, string>[], maxRows: number): string {
  if (rows.length === 0) return "No results returned.";

  const displayed = rows.slice(0, maxRows);
  const truncated = rows.length > maxRows;

  // Build a compact text table
  const lines: string[] = [];
  for (const row of displayed) {
    lines.push(
      Object.entries(row)
        .filter(([k]) => !k.startsWith("__"))
        .map(([k, v]) => `${k}=${v}`)
        .join("  |  ")
    );
  }

  const header = `${rows.length} result(s)${truncated ? ` (showing first ${maxRows})` : ""}`;
  return [header, "---", ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerTools(pi: ExtensionAPI, getConfig: () => SplunkConfig): void {
  // ── splunk_search ────────────────────────────────────────────────────────
  pi.registerTool({
    name: "splunk_search",
    label: "Splunk Search",
    description:
      "Run a Splunk SPL search query against Splunk Cloud asynchronously. " +
      "Polls for completion and returns matching log events. " +
      "Prefer this over splunk_oneshot for queries spanning large time ranges.",
    promptSnippet:
      "Run an async SPL query against Splunk Cloud and return log results",
    promptGuidelines: [
      "Always include a time range (earliestTime / latestTime) to avoid unbounded scans.",
      "Prefix field-only queries with 'search' or use '| ' for generating commands.",
      "Use splunk_list_indexes first to discover available indexes.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description:
          "SPL search query. E.g. 'index=main error | stats count by host'. " +
          "Do not prepend 'search' — the tool handles that automatically unless the query starts with |.",
      }),
      earliestTime: Type.Optional(
        Type.String({
          description:
            "Earliest time bound. Splunk relative time syntax: -1h, -7d, -30m. " +
            "Absolute ISO: 2024-01-01T00:00:00. Defaults to -1h.",
        })
      ),
      latestTime: Type.Optional(
        Type.String({
          description: "Latest time bound. Defaults to 'now'.",
        })
      ),
      maxResults: Type.Optional(
        Type.Number({
          description: "Maximum results to return. Defaults to 100.",
          minimum: 1,
          maximum: 10000,
        })
      ),
      app: Type.Optional(
        Type.String({
          description: "Splunk app context. Defaults to 'search'.",
        })
      ),
    }),

    async execute(toolCallId, params, signal, onUpdate) {
      const cfg = getConfig();
      const earliest = params.earliestTime ?? "-1h";
      const latest = params.latestTime ?? "now";
      const max = params.maxResults ?? 100;

      onUpdate?.({
        content: [{ type: "text", text: `Creating search job…` }],
      });

      const sid = await createSearchJob(
        cfg,
        {
          query: params.query,
          earliestTime: earliest,
          latestTime: latest,
          app: params.app,
        },
        signal
      );

      onUpdate?.({
        content: [{ type: "text", text: `Job created (sid=${sid}). Polling for completion…` }],
      });

      const jobStatus = await waitForJob(cfg, sid, signal, (status) => {
        const pct = Math.round(status.doneProgress * 100);
        onUpdate?.({
          content: [
            {
              type: "text",
              text: `[${pct}%] ${status.dispatchState} — scanned ${status.scanCount} events`,
            },
          ],
        });
      });

      const result = await getJobResults(cfg, sid, max, signal);
      const text = fmtResults(result.results, max);

      return {
        content: [{ type: "text", text }],
        details: {
          sid,
          status: jobStatus,
          resultCount: result.results.length,
          results: result.results.slice(0, 500), // cap stored details
        },
      };
    },
  });

  // ── splunk_oneshot ───────────────────────────────────────────────────────
  pi.registerTool({
    name: "splunk_oneshot",
    label: "Splunk Oneshot Search",
    description:
      "Run a quick synchronous SPL search against Splunk Cloud. " +
      "Best for narrow time ranges or real-time queries. " +
      "For large time ranges use splunk_search instead.",
    promptSnippet:
      "Run a fast synchronous SPL query against Splunk Cloud",
    parameters: Type.Object({
      query: Type.String({
        description:
          "SPL search query. E.g. 'index=main level=error | head 20'.",
      }),
      earliestTime: Type.Optional(
        Type.String({
          description: "Earliest time. Defaults to -15m.",
        })
      ),
      latestTime: Type.Optional(
        Type.String({
          description: "Latest time. Defaults to 'now'.",
        })
      ),
      maxResults: Type.Optional(
        Type.Number({
          description: "Max results. Defaults to 100.",
          minimum: 1,
          maximum: 5000,
        })
      ),
      app: Type.Optional(
        Type.String({
          description: "Splunk app context. Defaults to 'search'.",
        })
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      const cfg = getConfig();

      onUpdate?.({
        content: [{ type: "text", text: "Running oneshot search…" }],
      });

      const rows = await oneshotSearch(
        cfg,
        {
          query: params.query,
          earliestTime: params.earliestTime ?? "-15m",
          latestTime: params.latestTime ?? "now",
          maxResults: params.maxResults ?? 100,
          app: params.app,
        },
        signal
      );

      const text = fmtResults(rows, params.maxResults ?? 100);

      return {
        content: [{ type: "text", text }],
        details: {
          resultCount: rows.length,
          results: rows.slice(0, 500),
        },
      };
    },
  });

  // ── splunk_list_indexes ──────────────────────────────────────────────────
  pi.registerTool({
    name: "splunk_list_indexes",
    label: "Splunk List Indexes",
    description:
      "List all Splunk Cloud indexes accessible to the configured user. " +
      "Call this first to discover available data sources before writing searches.",
    promptSnippet: "List available Splunk Cloud indexes",
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, signal) {
      const cfg = getConfig();
      const indexes = await listIndexes(cfg, signal);

      if (indexes.length === 0) {
        return {
          content: [{ type: "text", text: "No indexes found." }],
          details: { indexes: [] },
        };
      }

      const lines = indexes.map(
        (idx) =>
          `${idx.name.padEnd(30)} | ${String(idx.totalEventCount).padStart(12)} events` +
          ` | ${idx.currentDBSizeMB} MB | ${idx.dataType}`
      );

      const text = ["name                           | total events | size MB | type", "-".repeat(70), ...lines].join("\n");

      return {
        content: [{ type: "text", text }],
        details: { indexes },
      };
    },
  });

  // ── splunk_list_jobs ─────────────────────────────────────────────────────
  pi.registerTool({
    name: "splunk_list_jobs",
    label: "Splunk List Jobs",
    description:
      "List recent Splunk search jobs visible to the configured user. " +
      "Useful to inspect running or completed jobs.",
    promptSnippet: "List recent Splunk search jobs",
    parameters: Type.Object({
      count: Type.Optional(
        Type.Number({
          description: "Number of jobs to return. Defaults to 20.",
          minimum: 1,
          maximum: 100,
        })
      ),
    }),

    async execute(_toolCallId, params, signal) {
      const cfg = getConfig();
      const jobs = await listJobs(cfg, params.count ?? 20, signal);

      if (jobs.length === 0) {
        return {
          content: [{ type: "text", text: "No recent jobs found." }],
          details: { jobs: [] },
        };
      }

      const lines = jobs.map(
        (j) =>
          `${j.sid}  ${j.dispatchState.padEnd(12)}  ${j.resultCount} results  ${j.runDuration.toFixed(2)}s\n  ${j.search.slice(0, 100)}`
      );

      return {
        content: [{ type: "text", text: lines.join("\n\n") }],
        details: { jobs },
      };
    },
  });
}
