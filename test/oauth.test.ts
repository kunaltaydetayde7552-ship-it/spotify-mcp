import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { allowedUser, checkRedirect } from "../src/auth";

const base = "https://spotify-mcp.your-subdomain.workers.dev";
const worker = exports.default as { fetch(request: Request): Promise<Response> };

describe("redirects", () => {
  it("allow only claude.ai, chatgpt.com and loopback", () => {
    expect(checkRedirect("https://claude.ai/api/mcp/auth_callback").allowed).toBe(true);
    expect(checkRedirect("https://chatgpt.com/connector_platform_oauth_redirect").allowed).toBe(true);
    expect(checkRedirect("http://localhost:33418/callback")).toMatchObject({ allowed: true, isLocal: true });
    expect(checkRedirect("http://claude.ai/cb").allowed).toBe(false);
    expect(checkRedirect("https://claude.ai.evil.example/cb").allowed).toBe(false);
    expect(checkRedirect("not a url").allowed).toBe(false);
  });
});

describe("allowlist", () => {
  it("is open when empty and exact when set", () => {
    const env = (list: string) => ({ ALLOWED_SPOTIFY_USERS: list }) as Env;
    expect(allowedUser(env(""), "anyone")).toBe(true);
    expect(allowedUser(env("alice, bob"), "bob")).toBe(true);
    expect(allowedUser(env("alice,bob"), "mallory")).toBe(false);
  });
});

describe("worker", () => {
  it("rejects /mcp without a token and points to its metadata", async () => {
    const response = await worker.fetch(new Request(`${base}/mcp`, { method: "POST" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/resource_metadata=/);
  });

  it("publishes OAuth metadata with dynamic registration", async () => {
    const response = await worker.fetch(new Request(`${base}/.well-known/oauth-authorization-server`));
    const meta = (await response.json()) as Record<string, unknown>;
    expect(meta.authorization_endpoint).toBe(`${base}/authorize`);
    expect(meta.registration_endpoint).toBe(`${base}/oauth/register`);
  });

  it("refuses a client whose redirect is not on the allowlist", async () => {
    const registered = await worker.fetch(
      new Request(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Evil", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
      }),
    );
    const { client_id } = (await registered.json()) as { client_id: string };
    const url = new URL(`${base}/authorize`);
    for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: "https://evil.example/cb", code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s" })) {
      url.searchParams.set(k, v);
    }
    const response = await worker.fetch(new Request(url));
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/only accepts connections/);
  });

  it("asks for consent, then sends the browser to Spotify with the configured callback", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const registered = await worker.fetch(
      new Request(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
      }),
    );
    const { client_id } = (await registered.json()) as { client_id: string };
    const url = new URL(`${base}/authorize`);
    for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: redirectUri, code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s" })) {
      url.searchParams.set(k, v);
    }
    const consent = await worker.fetch(new Request(url));
    expect(consent.status).toBe(200);
    const html = await consent.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
    const cookie = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const approved = await worker.fetch(
      new Request(url, { method: "POST", redirect: "manual", headers: { Cookie: cookie }, body: new URLSearchParams({ handle, decision: "approve" }) }),
    );
    expect(approved.status).toBe(302);
    const spotify = new URL(approved.headers.get("Location")!);
    expect(spotify.origin + spotify.pathname).toBe("https://accounts.spotify.com/authorize");
    expect(spotify.searchParams.get("client_id")).toBe("test-client-id");
    expect(spotify.searchParams.get("redirect_uri")).toBe(`${base}/callback`);
    expect(spotify.searchParams.get("scope")).toBe("user-read-playback-state user-modify-playback-state user-read-currently-playing");
    expect(spotify.searchParams.get("state")).toBeTruthy();
  });

  it("refuses a callback that is not bound to this browser", async () => {
    const response = await worker.fetch(new Request(`${base}/callback?code=abc&state=forged`, { redirect: "manual" }));
    expect(response.status).toBe(400);
  });
});
