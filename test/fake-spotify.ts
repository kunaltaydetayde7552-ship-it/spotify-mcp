// A simulated Spotify for tests: records every call and answers like the Web API.
import type { Fetcher } from "../src/spotify";

export type Call = { method: string; url: URL; body?: unknown; auth: string | null };

export function fakeSpotify(options: { activeDevice?: boolean; expireFirstToken?: boolean; searchDenied?: "scope" | "premium" | "unknown" } = {}) {
  const calls: Call[] = [];
  let token = "access-1";
  let rejectedOnce = false;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

  const fetcher: Fetcher = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const raw = init?.body;
    const body = typeof raw === "string" && raw ? JSON.parse(raw) : raw instanceof URLSearchParams ? Object.fromEntries(raw) : undefined;
    const auth = new Headers(init?.headers).get("Authorization");
    calls.push({ method, url, body, auth });

    if (url.href === "https://accounts.spotify.com/api/token") {
      if (auth !== `Basic ${btoa("test-client-id:test-client-secret")}`) return json({ error: "invalid_client" }, 401);
      const form = body as Record<string, string>;
      if (form.grant_type === "refresh_token" && form.refresh_token === "revoked") return json({ error: "invalid_grant", error_description: "Refresh token revoked" }, 400);
      token = `access-${calls.length + 1}`;
      return json({ access_token: token, expires_in: 3600, ...(form.grant_type === "authorization_code" ? { refresh_token: "refresh-1" } : {}) });
    }

    if (options.expireFirstToken && !rejectedOnce && auth === "Bearer access-1") {
      rejectedOnce = true;
      return json({ error: { status: 401, message: "The access token expired" } }, 401);
    }
    if (url.pathname.startsWith("/v1/me/player") && options.activeDevice === false && !url.searchParams.get("device_id") && url.pathname !== "/v1/me/player/devices") {
      if (url.pathname === "/v1/me/player" && method === "GET") return new Response(null, { status: 204 });
      return json({ error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } }, 404);
    }

    switch (`${method} ${url.pathname}`) {
      case "GET /v1/me":
        return json({ id: "test-user", display_name: "Test User" });
      case "GET /v1/me/player":
        return json({
          is_playing: true,
          progress_ms: 61000,
          shuffle_state: false,
          repeat_state: "off",
          currently_playing_type: "track",
          device: { id: "dev-1", name: "Laptop", type: "Computer", is_active: true, is_restricted: false, volume_percent: 40 },
          item: { name: "Song", uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC", duration_ms: 200000, artists: [{ name: "Artist" }], album: { name: "Album" } },
          context: { type: "playlist", uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M" },
        });
      case "GET /v1/me/player/devices":
        return json({ devices: [{ id: "dev-1", name: "Laptop", type: "Computer", is_active: true, is_restricted: false, volume_percent: 40, supports_volume: true }] });
      case "GET /v1/me/player/queue":
        return json({ currently_playing: { name: "Song", uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC" }, queue: [{ name: "Next", uri: "spotify:track:0VjIjW4GlUZAMYd2vXMi3b" }] });
      case "GET /v1/search":
        if (options.searchDenied === "scope") return json({ error: { status: 403, message: "Insufficient client scope", reason: "INSUFFICIENT_SCOPE" } }, 403);
        if (options.searchDenied === "premium") return json({ error: { status: 403, message: "Premium required", reason: "PREMIUM_REQUIRED" } }, 403);
        if (options.searchDenied === "unknown") return json({ error: { status: 403, message: "Forbidden" } }, 403);
        return json({ tracks: { items: [{ name: "Found", uri: "spotify:track:0VjIjW4GlUZAMYd2vXMi3b", artists: [{ name: "Band" }], album: { name: "LP" }, duration_ms: 1 }, null] } });
      case "PUT /v1/me/player/volume":
        if (url.searchParams.get("device_id") === "phone") {
          return json({ error: { status: 403, message: "Player command failed: Restriction violated", reason: "VOLUME_CONTROL_DISALLOW" } }, 403);
        }
        return new Response(null, { status: 204 });
      case "PUT /v1/me/player/play":
      case "PUT /v1/me/player/pause":
      case "POST /v1/me/player/next":
      case "POST /v1/me/player/previous":
      case "PUT /v1/me/player/seek":
      case "PUT /v1/me/player/shuffle":
      case "PUT /v1/me/player/repeat":
      case "PUT /v1/me/player":
      case "POST /v1/me/player/queue":
        return new Response(null, { status: 204 });
      default:
        return json({ error: { status: 404, message: "Unknown endpoint" } }, 404);
    }
  };

  return { fetcher, calls, playerCalls: () => calls.filter((c) => c.url.hostname === "api.spotify.com") };
}
