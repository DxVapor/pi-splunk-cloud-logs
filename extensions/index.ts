/**
 * pi-splunk-cloud-logs — Main extension entry point.
 *
 * Provides Splunk Cloud log querying tools inside the pi coding agent.
 *
 * ## Quick start
 *
 * Set environment variables (choose one auth method):
 *
 *   # OAuth 2 client credentials (preferred)
 *   export SPLUNK_HOST=myorg.splunkcloud.com
 *   export SPLUNK_CLIENT_ID=your-client-id
 *   export SPLUNK_CLIENT_SECRET=your-client-secret
 *
 *   # OR bearer token
 *   export SPLUNK_HOST=myorg.splunkcloud.com
 *   export SPLUNK_TOKEN=eyJ...
 *
 * Then start pi. To configure interactively run /splunk-config.
 * To test connectivity run /splunk-test.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { resolveAuthConfig, AuthConfig } from "./auth.js";
import { testConnection, SplunkConfig } from "./client.js";
import { registerTools } from "./tools.js";

// ---------------------------------------------------------------------------
// Persisted config (survives /reload via session entries)
// ---------------------------------------------------------------------------

interface PersistedConfig {
  host: string;
  port: number;
  authKind: "oauth" | "token";
  // Credentials are NOT persisted to session storage for security.
  // They are always sourced from env vars or from the runtime override below.
}

const CUSTOM_TYPE = "splunk-cloud-config";

// Runtime-only auth override (set via /splunk-config if user provides creds
// interactively). Cleared on session shutdown.
let runtimeAuth: AuthConfig | undefined;
let runtimeConfig: PersistedConfig | undefined;

function buildConfig(persisted?: PersistedConfig): SplunkConfig {
  const host = persisted?.host ?? process.env.SPLUNK_HOST ?? "";
  const port = persisted?.port ?? Number(process.env.SPLUNK_PORT ?? "8089");

  if (!host) {
    throw new Error(
      "Splunk host not configured. Set SPLUNK_HOST or run /splunk-config."
    );
  }

  const auth = resolveAuthConfig(runtimeAuth);

  return { host, port, auth };
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
  // Restore persisted config on session start / reload
  pi.on("session_start", async (_event, ctx) => {
    runtimeConfig = undefined;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
        runtimeConfig = entry.data as PersistedConfig;
      }
    }

    // Show status if configured
    const host = runtimeConfig?.host ?? process.env.SPLUNK_HOST;
    if (host) {
      ctx.ui.setStatus("splunk", `Splunk: ${host}`);
    }
  });

  pi.on("session_shutdown", async () => {
    runtimeAuth = undefined;
    runtimeConfig = undefined;
  });

  // ── Register Splunk tools ────────────────────────────────────────────────
  registerTools(pi, () => buildConfig(runtimeConfig));

  // ── /splunk-config command ───────────────────────────────────────────────
  pi.registerCommand("splunk-config", {
    description: "Configure Splunk Cloud connection (host, port, auth)",
    handler: async (_args, ctx) => {
      // Host
      const host = await ctx.ui.input(
        "Splunk Cloud host",
        runtimeConfig?.host ?? process.env.SPLUNK_HOST ?? "",
        "e.g. myorg.splunkcloud.com"
      );
      if (!host) {
        ctx.ui.notify("Configuration cancelled.", "info");
        return;
      }

      const portStr = await ctx.ui.input(
        "Port",
        String(runtimeConfig?.port ?? process.env.SPLUNK_PORT ?? "8089"),
        "Default: 8089"
      );
      const port = Number(portStr) || 8089;

      // Auth method
      const authKind = await ctx.ui.select<"oauth" | "token">(
        "Authentication method",
        [
          { label: "OAuth 2 client credentials (recommended)", value: "oauth" },
          { label: "Static bearer token", value: "token" },
        ]
      );
      if (!authKind) {
        ctx.ui.notify("Configuration cancelled.", "info");
        return;
      }

      if (authKind === "oauth") {
        const clientId = await ctx.ui.input(
          "Client ID",
          process.env.SPLUNK_CLIENT_ID ?? "",
          "OAuth2 client_id from Splunk"
        );
        const clientSecret = await ctx.ui.input(
          "Client Secret",
          process.env.SPLUNK_CLIENT_SECRET ?? "",
          "OAuth2 client_secret (stored in memory only)"
        );
        if (!clientId || !clientSecret) {
          ctx.ui.notify("Configuration cancelled.", "info");
          return;
        }
        runtimeAuth = { kind: "oauth", clientId, clientSecret };
      } else {
        const token = await ctx.ui.input(
          "Bearer token",
          process.env.SPLUNK_TOKEN ?? "",
          "Splunk authentication token (stored in memory only)"
        );
        if (!token) {
          ctx.ui.notify("Configuration cancelled.", "info");
          return;
        }
        runtimeAuth = { kind: "token", token };
      }

      // Persist non-sensitive config to session
      runtimeConfig = { host, port, authKind };
      pi.appendEntry(CUSTOM_TYPE, runtimeConfig);
      ctx.ui.setStatus("splunk", `Splunk: ${host}`);
      ctx.ui.notify(`Splunk configured: ${host}:${port} (${authKind})`, "success");
    },
  });

  // ── /splunk-test command ─────────────────────────────────────────────────
  pi.registerCommand("splunk-test", {
    description: "Test Splunk Cloud connectivity and display server info",
    handler: async (_args, ctx) => {
      let cfg: SplunkConfig;
      try {
        cfg = buildConfig(runtimeConfig);
      } catch (err) {
        ctx.ui.notify(
          `Config error: ${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
        return;
      }

      ctx.ui.notify("Testing Splunk connection…", "info");

      try {
        const info = await testConnection(cfg);
        ctx.ui.notify(
          `Connected! Splunk ${info.version} (build ${info.build}) — ${info.serverName}`,
          "success"
        );
      } catch (err) {
        ctx.ui.notify(
          `Connection failed: ${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
      }
    },
  });
}
