import { enrollment } from "./enrollment";
export { Enrollment } from "./enrollment";
import { env } from "cloudflare:workers";
import { GrantType, OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { type AuthEnv, credentials, defaultHandler } from "./auth";
import { createServer } from "./mcp";
import { refreshTokens, SpotifyError, type SpotifyProps } from "./spotify";

const mcpHandler = createMcpHandler(() => createServer());

// Our access tokens expire a minute before Spotify's, so clients refresh with
// us in time and the grant always carries a working Spotify token.
const ttlFor = (props: SpotifyProps) => Math.max(60, Math.floor((props.expiresAt - Date.now()) / 1000) - 60);

const provider = new OAuthProvider<AuthEnv>({
  apiRoute: "/mcp",
  apiHandler: { fetch: (request: Request, env: Env, ctx: ExecutionContext) => mcpHandler(request, env, ctx) },
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ["offline_access"],
  // A connection lives while it is used: each refresh extends it by 90 days.
  refreshTokenTTL: 90 * 24 * 3600,
  refreshTokenIdleTTL: 90 * 24 * 3600,
  resourceMetadata: { resource: env.MCP_RESOURCE },
  tokenExchangeCallback: async ({ grantType, props, env }) => {
    const current = props as SpotifyProps;
    if (grantType === GrantType.AUTHORIZATION_CODE) {
      if (!(await enrollment(env)?.claim())) throw new OAuthError("invalid_grant", { description: "Enrollment closed." });
      return { accessTokenTTL: ttlFor(current) };
    }
    if (grantType !== GrantType.REFRESH_TOKEN) return;
    const creds = credentials(env);
    if (!creds) throw new OAuthError("server_error", { description: "Spotify credentials are not configured.", statusCode: 500 });
    try {
      const fresh = await refreshTokens(creds, current.refreshToken);
      const newProps: SpotifyProps = { ...current, ...fresh };
      return { newProps, accessTokenTTL: ttlFor(newProps) };
    } catch (error) {
      if (error instanceof SpotifyError && error.reason === "invalid_grant") {
        // Revoked in Spotify (Account → Manage apps) or the app was reset: sign in again.
        throw new OAuthError("invalid_grant", { description: "The Spotify authorization was revoked. Reconnect." });
      }
      if (error instanceof SpotifyError) {
        throw new OAuthError("temporarily_unavailable", { description: error.message, statusCode: 503, headers: { "Retry-After": "30" } });
      }
      throw error;
    }
  },
});

const enrollmentPaths = new Set(["/", "/authorize", "/callback", "/oauth/register"]);

export default {
  async fetch(request: Request, env: AuthEnv, ctx: ExecutionContext) {
    if (enrollmentPaths.has(new URL(request.url).pathname) && !(await enrollment(env)?.open())) {
      return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return provider.fetch(request, env, ctx);
  },
};
