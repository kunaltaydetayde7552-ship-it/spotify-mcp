import { validOwner } from "./enrollment";
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { authorizeUrl, type Credentials, exchangeCode, fetchProfile, SpotifyError, type SpotifyProps } from "./spotify";

export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export const CALLBACK_PATH = "/callback";

// Only claude.ai, chatgpt.com (HTTPS) and local loopback callbacks (Claude
// Code, Codex CLI and other native MCP clients, RFC 8252) may receive a code.
const WEB_REDIRECT_HOSTS = new Set(["claude.ai", "claude.com", "chatgpt.com"]);
const LOCAL_REDIRECT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function checkRedirect(redirectUri: string): { allowed: boolean; host: string; isLocal: boolean } {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return { allowed: false, host: redirectUri, isLocal: false };
  }
  const host = url.hostname.toLowerCase();
  if (WEB_REDIRECT_HOSTS.has(host) && url.protocol === "https:") return { allowed: true, host, isLocal: false };
  if (LOCAL_REDIRECT_HOSTS.has(host) && (url.protocol === "http:" || url.protocol === "https:")) {
    return { allowed: true, host: url.host, isLocal: true };
  }
  return { allowed: false, host: host || redirectUri, isLocal: false };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(status: number, body: string, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.spotify.com; frame-ancestors 'none'");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark">
<style>
:root{color-scheme:light dark}
body{font:15px/1.45 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;color:light-dark(#141413,#faf9f5);background:light-dark(#fff,#171716)}
h1{font-size:1.25rem;margin:0 0 .75rem}
code{font-size:.875em}
.meta{color:light-dark(#555,#aaa);font-size:.875rem}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:1rem}
button{font:inherit;padding:8px 16px;border-radius:8px;cursor:pointer;border:1px solid light-dark(#bbb,#555);background:transparent;color:inherit}
button.primary{border:none;font-weight:600;background:#1db954;color:#000}
</style>${body}`,
    { status, headers },
  );
}

const notFound = () => new Response("Not found", { status: 404 });

export function credentials(env: Env): Credentials | undefined {
  const clientId = env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/** The redirect URI registered in the Spotify app: <origin of MCP_RESOURCE>/callback. */
export function callbackUrl(env: Env): string {
  return new URL(CALLBACK_PATH, env.MCP_RESOURCE).toString();
}

/** Optional allowlist of Spotify user IDs (comma-separated). Empty: anyone Spotify lets sign in to the app. */
export function allowedUser(env: Env, userId: string): boolean {
  const list = (env.ALLOWED_SPOTIFY_USERS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return list.length === 0 || list.includes(userId);
}

function consentPage(details: ConsentDescription, handle: string, redirect: { host: string; isLocal: boolean }): string {
  const name = escape(details.clientName);
  const where = redirect.isLocal
    ? `a local client on your machine (<strong>${escape(redirect.host)}</strong>). Any program on that machine could be listening there`
    : `<strong>${escape(redirect.host)}</strong>`;
  return `<title>Connect ${name} to Spotify</title>
<h1>Allow ${name} to control your Spotify playback?</h1>
<p>Access goes to ${where}.</p>
<p class="meta">It can see what is playing and your devices, and play, pause, skip, seek, change volume, shuffle, repeat and the queue. It cannot change your library or playlists. Next you sign in to Spotify.</p>
<form method="post">
  <label>Owner token <input type="password" name="owner" autocomplete="off" required></label>
  <input type="hidden" name="handle" value="${escape(handle)}">
  <div class="actions"><button class="primary" name="decision" value="approve">Continue to Spotify</button> <button name="decision" value="deny" formnovalidate>Deny</button></div>
</form>`;
}

async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const creds = credentials(env);
  if (!creds) return page(500, "<p>This server is missing <code>SPOTIFY_CLIENT_ID</code> or <code>SPOTIFY_CLIENT_SECRET</code>. Set them with <code>wrangler secret put</code>.</p>");

  if (request.method === "GET") {
    const authRequest = await oauth.parseAuthRequest(request);
    const redirect = checkRedirect(authRequest.redirectUri);
    if (!redirect.allowed) {
      return page(400, `<p>This server only accepts connections from claude.ai, ChatGPT, or localhost, not from ${escape(redirect.host)}.</p>`);
    }
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    return page(200, consentPage(details, consent.handle, redirect), consent.headers);
  }

  if (request.method !== "POST") return new Response(null, { status: 405 });
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  if (!(await validOwner(env, String(form.get("owner") ?? "").trim()))) {
    return page(403, "<p>Invalid owner token.</p>");
  }
  const approved = await oauth.approveConsent(request, handle, { scope: [] });
  // The library binds `state` to this browser with a cookie and returns the
  // approved request at the callback, once.
  const upstream = await oauth.beginUpstream(approved.request, { headers: approved.headers });
  // End the POST here. Browsers can enforce form-action on every redirect,
  // including the final hop back to the MCP client when Spotify skips consent.
  const destination = escape(authorizeUrl(creds, callbackUrl(env), upstream.state));
  upstream.headers.set("Referrer-Policy", "no-referrer");
  return page(200, `<title>Continue to Spotify</title>
<meta http-equiv="refresh" content="0;url=${destination}">
<h1>Connecting to Spotify…</h1>
<p>If this page stays open, <a href="${destination}">continue to Spotify</a>.</p>`, upstream.headers);
}

async function callback(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const creds = credentials(env);
  if (!creds) return page(500, "<p>Spotify credentials are not configured.</p>");
  const resumed = await oauth.finishUpstream(request);
  const params = new URL(request.url).searchParams;
  const back = (code: "access_denied" | "server_error", description: string) => {
    resumed.headers.set("Location", authorizationErrorRedirect(resumed.request, code, description));
    return new Response(null, { status: 302, headers: resumed.headers });
  };

  if (params.get("error")) return back("access_denied", `Spotify sign-in was cancelled (${params.get("error")}).`);
  const code = params.get("code");
  if (!code) return back("server_error", "Spotify did not return an authorization code.");

  let props: SpotifyProps;
  try {
    const tokens = await exchangeCode(creds, code, callbackUrl(env));
    const profile = await fetchProfile(tokens.accessToken);
    if (!allowedUser(env, profile.id)) {
      return page(403, `<p>The Spotify account <code>${escape(profile.id)}</code> is not allowed on this server.</p>`);
    }
    props = { userId: profile.id, displayName: profile.display_name ?? profile.id, ...tokens };
  } catch (error) {
    if (error instanceof SpotifyError) {
      return page(502, `<h1>Spotify sign-in failed</h1><p>${escape(error.message)}</p>
<p class="meta">Check that <code>${escape(callbackUrl(env))}</code> is a Redirect URI of your Spotify app, and that this account is listed under User Management while the app is in Development Mode.</p>`);
    }
    throw error;
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: resumed.request,
    userId: props.userId,
    metadata: { label: props.displayName },
    scope: resumed.request.scope,
    props,
  });
  resumed.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: resumed.headers });
}

function home(env: Env): Response {
  const mcp = escape(env.MCP_RESOURCE);
  return page(
    200,
    `<title>Spotify MCP</title><h1>Spotify MCP server</h1>
<p>Add <code>${mcp}</code> as a custom connector in Claude (Settings → Connectors) or as an MCP server in your client.</p>
<p class="meta">Source and setup: <a href="https://github.com/paulorsv01/spotify-mcp">github.com/paulorsv01/spotify-mcp</a></p>`,
  );
}

export const defaultHandler = {
  async fetch(request: Request, env: AuthEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/" && request.method === "GET") return home(env);
      if (pathname === "/authorize") return await authorize(request, env);
      if (pathname === CALLBACK_PATH && request.method === "GET") return await callback(request, env);
      return notFound();
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return page(400, `<p>${escape(message)}</p>`);
      }
      throw error;
    }
  },
};
