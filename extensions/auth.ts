/**
 * Splunk Cloud authentication module.
 *
 * Supports two auth methods (in priority order):
 *   1. OAuth2 client credentials — SPLUNK_CLIENT_ID + SPLUNK_CLIENT_SECRET
 *   2. Bearer token             — SPLUNK_TOKEN
 *
 * Tokens obtained via OAuth are cached and refreshed automatically before
 * expiry. Static bearer tokens are used as-is.
 */

export type AuthConfig =
  | { kind: "oauth"; clientId: string; clientSecret: string }
  | { kind: "token"; token: string };

export interface SplunkCredentials {
  /** Value to place in the Authorization header (without the scheme). */
  token: string;
  /** Scheme: "Bearer" for OAuth tokens and auth tokens. */
  scheme: "Bearer" | "Splunk";
}

interface OAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

interface CachedToken {
  value: string;
  expiresAt: number; // ms since epoch
}

// Module-level cache so tokens survive across tool calls within a session.
let cachedOAuthToken: CachedToken | null = null;

/**
 * Resolve auth config from explicit config or environment variables.
 * Throws if no usable auth source is found.
 */
export function resolveAuthConfig(
  override?: Partial<AuthConfig>
): AuthConfig {
  // Explicit override wins
  if (override?.kind === "oauth") {
    return override as AuthConfig;
  }
  if (override?.kind === "token") {
    return override as AuthConfig;
  }

  // Environment variables
  const clientId = process.env.SPLUNK_CLIENT_ID;
  const clientSecret = process.env.SPLUNK_CLIENT_SECRET;
  if (clientId && clientSecret) {
    return { kind: "oauth", clientId, clientSecret };
  }

  const token = process.env.SPLUNK_TOKEN;
  if (token) {
    return { kind: "token", token };
  }

  throw new Error(
    "No Splunk auth configured. Set SPLUNK_CLIENT_ID + SPLUNK_CLIENT_SECRET " +
      "(OAuth) or SPLUNK_TOKEN (bearer token), or run /splunk-config."
  );
}

/**
 * Obtain credentials to use for an API request.
 * For OAuth, fetches or returns a cached token.
 * For static tokens, returns them directly.
 */
export async function getCredentials(
  host: string,
  port: number,
  auth: AuthConfig,
  signal?: AbortSignal
): Promise<SplunkCredentials> {
  if (auth.kind === "token") {
    return { token: auth.token, scheme: "Bearer" };
  }

  // OAuth client credentials flow
  const now = Date.now();
  const bufferMs = 60_000; // refresh 1 minute before expiry

  if (cachedOAuthToken && cachedOAuthToken.expiresAt - bufferMs > now) {
    return { token: cachedOAuthToken.value, scheme: "Bearer" };
  }

  const url = `https://${host}:${port}/services/oauth2/token`;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: auth.clientId,
    client_secret: auth.clientSecret,
  });

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Splunk OAuth token request failed (${response.status}): ${text}`
    );
  }

  const data = (await response.json()) as OAuthTokenResponse;

  cachedOAuthToken = {
    value: data.access_token,
    expiresAt: now + data.expires_in * 1000,
  };

  return { token: cachedOAuthToken.value, scheme: "Bearer" };
}

/** Invalidate the cached OAuth token (e.g. after a 401). */
export function invalidateOAuthToken(): void {
  cachedOAuthToken = null;
}
