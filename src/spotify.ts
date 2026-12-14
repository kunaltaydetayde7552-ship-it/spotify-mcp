// Spotify Web API client: token exchange and refresh with the owner's own app
// (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET), and player calls with errors
// turned into messages a model can act on.

export const SPOTIFY_SCOPES = ["user-read-playback-state", "user-modify-playback-state", "user-read-currently-playing"] as const;

export const ACCOUNTS_URL = "https://accounts.spotify.com";
export const API_URL = "https://api.spotify.com/v1";

/** What the Worker keeps per connection, inside the OAuth grant (encrypted at rest by the provider). */
export type SpotifyProps = {
  userId: string;
  displayName: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds when accessToken stops working. */
  expiresAt: number;
};

export type Credentials = { clientId: string; clientSecret: string };

export type Fetcher = typeof fetch;

export class SpotifyError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "SpotifyError";
  }
}

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; scope?: string };

function basicAuth({ clientId, clientSecret }: Credentials): string {
  return `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
}

async function tokenRequest(creds: Credentials, body: Record<string, string>, fetcher: Fetcher): Promise<TokenResponse> {
  const response = await fetcher(`${ACCOUNTS_URL}/api/token`, {
    method: "POST",
    headers: { Authorization: basicAuth(creds), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const data = (await response.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; error_description?: string };
  if (!response.ok || typeof data.access_token !== "string" || typeof data.expires_in !== "number") {
    const reason = data.error ?? "token_error";
    throw new SpotifyError(`Spotify refused the token request: ${data.error_description ?? reason}`, response.status, reason);
  }
  return data as TokenResponse;
}

export function authorizeUrl(creds: Credentials, redirectUri: string, state: string): string {
  const url = new URL(`${ACCOUNTS_URL}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", creds.clientId);
  url.searchParams.set("scope", SPOTIFY_SCOPES.join(" "));
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangeCode(creds: Credentials, code: string, redirectUri: string, fetcher: Fetcher = fetch) {
  const token = await tokenRequest(creds, { grant_type: "authorization_code", code, redirect_uri: redirectUri }, fetcher);
  if (!token.refresh_token) throw new SpotifyError("Spotify did not return a refresh token.", 502);
  return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() + token.expires_in * 1000 };
}

/** Returns fresh tokens. Spotify may rotate the refresh token; if it does not, the old one stays valid. */
export async function refreshTokens(creds: Credentials, refreshToken: string, fetcher: Fetcher = fetch) {
  const token = await tokenRequest(creds, { grant_type: "refresh_token", refresh_token: refreshToken }, fetcher);
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? refreshToken,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
}

export async function fetchProfile(accessToken: string, fetcher: Fetcher = fetch): Promise<{ id: string; display_name: string | null }> {
  const response = await fetcher(`${API_URL}/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw await apiError(response);
  return (await response.json()) as { id: string; display_name: string | null };
}

const HINTS: Record<string, string> = {
  NO_ACTIVE_DEVICE: "No active Spotify device. Open Spotify on a phone, computer or speaker, or call list_devices and pass a device_id (or use transfer_playback).",
  PREMIUM_REQUIRED: "Spotify Premium is required to control playback.",
};

function operationName(url: string): string {
  try {
    const path = new URL(url).pathname.split("/").filter(Boolean);
    return path.at(-1) ?? "request";
  } catch {
    return "request";
  }
}

async function apiError(response: Response, requestUrl = response.url): Promise<SpotifyError> {
  const body = (await response.json().catch(() => undefined)) as { error?: { message?: string; reason?: string } } | undefined;
  const reason = body?.error?.reason;
  const message = body?.error?.message ?? response.statusText ?? "unknown error";
  if (reason && HINTS[reason]) return new SpotifyError(HINTS[reason], response.status, reason);
  if (reason === "INSUFFICIENT_SCOPE" || /insufficient client scope/i.test(message)) {
    const operation = operationName(requestUrl);
    return new SpotifyError(
      `Spotify denied the ${operation} request because the granted permissions do not include the required scope. Check the permission needed for ${operation} in the Spotify app, then reconnect the connector to grant it.`,
      403,
      reason,
    );
  }
  switch (response.status) {
    case 401:
      return new SpotifyError("Spotify rejected the access token. Reconnect the connector.", 401, reason);
    case 403:
      return new SpotifyError(
        `Spotify refused this action (${message}). Playback control needs Premium, and a Development Mode app only works for users added under User Management in the Spotify developer dashboard.`,
        403,
        reason,
      );
    case 404:
      return new SpotifyError(response.url.includes("/me/player") ? HINTS.NO_ACTIVE_DEVICE! : `Not found: ${message}`, 404, reason);
    case 429: {
      const retry = response.headers.get("Retry-After");
      return new SpotifyError(`Spotify rate limit reached${retry ? `; retry in ${retry} s` : ""}.`, 429, reason);
    }
    default:
      return new SpotifyError(`Spotify API error ${response.status}: ${message}`, response.status, reason);
  }
}

type Query = Record<string, string | number | boolean | undefined>;

/**
 * Calls the Web API with the connection's token. Refreshes the access token
 * when it has expired or Spotify answers 401, once per call. The refreshed
 * token lives only for this request; the grant is updated when the client
 * refreshes its own token (see tokenExchangeCallback in index.ts).
 */
export class SpotifyClient {
  private accessToken: string;
  private refreshed = false;

  constructor(
    private readonly props: SpotifyProps,
    private readonly creds: Credentials,
    private readonly fetcher: Fetcher = fetch,
  ) {
    this.accessToken = props.accessToken;
  }

  private async refresh(): Promise<void> {
    const fresh = await refreshTokens(this.creds, this.props.refreshToken, this.fetcher);
    this.accessToken = fresh.accessToken;
    this.refreshed = true;
  }

  async request<T = unknown>(method: string, path: string, options: { query?: Query; body?: unknown } = {}): Promise<T | undefined> {
    if (!this.refreshed && Date.now() >= this.props.expiresAt - 30_000) await this.refresh();
    const url = new URL(`${API_URL}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    // Workers rejects native fetch when called as a method of SpotifyClient.
    const { fetcher } = this;
    const send = () =>
      fetcher(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : method === "GET" ? undefined : "",
      });
    let response = await send();
    if (response.status === 401 && !this.refreshed) {
      await this.refresh();
      response = await send();
    }
    if (!response.ok) throw await apiError(response, url.toString());
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Some player endpoints answer 200 with a snapshot id or plain text.
      return undefined;
    }
  }
}

const URI_TYPES = ["track", "episode", "album", "playlist", "artist", "show"] as const;
export type UriType = (typeof URI_TYPES)[number];

/**
 * Accepts spotify:<type>:<id> or an open.spotify.com link (with or without a
 * locale segment such as /intl-pt/) and returns the canonical URI.
 */
export function normalizeUri(input: string): { uri: string; type: UriType } {
  const value = input.trim();
  const fromUri = /^spotify:(track|episode|album|playlist|artist|show):([A-Za-z0-9]{22})$/.exec(value);
  if (fromUri) return { uri: value, type: fromUri[1] as UriType };
  try {
    const url = new URL(value);
    if (url.hostname === "open.spotify.com") {
      const parts = url.pathname.split("/").filter(Boolean).filter((part) => !part.startsWith("intl-"));
      const [type, id] = parts;
      if (type && id && (URI_TYPES as readonly string[]).includes(type) && /^[A-Za-z0-9]{22}$/.test(id)) {
        return { uri: `spotify:${type}:${id}`, type: type as UriType };
      }
    }
  } catch {
    // not a URL
  }
  throw new SpotifyError(`Not a Spotify URI or link: ${input}. Use spotify:track:<id> or an open.spotify.com link.`, 400);
}
