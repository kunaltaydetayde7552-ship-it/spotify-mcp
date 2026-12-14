import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";

const base = new URL(env.MCP_RESOURCE).origin;
const worker = exports.default as { fetch(request: Request): Promise<Response> };

it("closes enrollment after consent and token exchange but lets the client refresh", async () => {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const registered = await worker.fetch(
    new Request(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    }),
  );
  const { client_id } = (await registered.json()) as { client_id: string };
  const url = new URL(`${base}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: redirectUri, code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope: "offline_access", code_challenge_method: "S256", state: "s" })) {
    url.searchParams.set(k, v);
  }
  const consent = await worker.fetch(new Request(url));
  expect(consent.status).toBe(200);
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const cookie = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  const wrong = await worker.fetch(
    new Request(url, { method: "POST", headers: { Cookie: cookie }, body: new URLSearchParams({ handle, decision: "approve", owner: "wrong" }) }),
  );
  expect(wrong.status).toBe(403);
  const approved = await worker.fetch(
    new Request(url, { method: "POST", redirect: "manual", headers: { Cookie: cookie }, body: new URLSearchParams({ handle, decision: "approve", owner: "test-owner" }) }),
  );
  // A redirect chain from the form POST can be blocked on the final hop to ChatGPT.
  expect(approved.status).toBe(200);
  expect(approved.headers.has("Location")).toBe(false);
  expect(approved.headers.get("Referrer-Policy")).toBe("no-referrer");
  const handoff = await approved.text();
  expect(handoff).not.toContain("test-owner");
  const link = /<a href="([^"]+)"/.exec(handoff)![1]!;
  expect(handoff).toContain(`http-equiv="refresh" content="0;url=${link}"`);
  const spotify = new URL(link.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
  expect(spotify.origin + spotify.pathname).toBe("https://accounts.spotify.com/authorize");
  expect(spotify.searchParams.get("client_id")).toBe("test-client-id");
  expect(spotify.searchParams.get("redirect_uri")).toBe(`${base}/callback`);
  expect(spotify.searchParams.get("scope")).toBe("user-read-playback-state user-modify-playback-state user-read-currently-playing");
  const state = spotify.searchParams.get("state")!;
  expect(state).toBeTruthy();
  const session = approved.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const api = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const target = String(input);
    if (target.endsWith("/me")) return Response.json({ id: "test" });
    if (target.endsWith("/api/token")) return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    throw new Error("Unexpected upstream request");
  });
  try {
    const callback = await worker.fetch(new Request(base + "/callback?" + new URLSearchParams({ code: "test", state }), {
      redirect: "manual", headers: { Cookie: session },
    }));
    expect(callback.status).toBe(302);
    const returned = new URL(callback.headers.get("Location")!);
    expect(returned.origin + returned.pathname).toBe(redirectUri);
    const code = returned.searchParams.get("code")!;
    const exchange = (fields: Record<string, string>) => worker.fetch(new Request(base + "/oauth/token", {
      method: "POST", body: new URLSearchParams({ client_id, ...fields }),
    }));
    const issued = await exchange({
      grant_type: "authorization_code", code, redirect_uri: redirectUri,
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    });
    expect(issued.status).toBe(200);
    const { refresh_token } = await issued.json() as { refresh_token: string };
    expect(refresh_token).toBeTruthy();
    for (const path of ["/", "/authorize", "/callback", "/oauth/register"]) {
      expect((await worker.fetch(new Request(base + path))).status).toBe(404);
    }
    const refreshed = await exchange({ grant_type: "refresh_token", refresh_token });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toHaveProperty("access_token");
  } finally {
    api.mockRestore();
  }
});
