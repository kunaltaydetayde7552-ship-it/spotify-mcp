# spotify-mcp

[![CI](https://github.com/paulorsv01/spotify-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/paulorsv01/spotify-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted remote MCP server that controls Spotify playback through the [Spotify Web API](https://developer.spotify.com/documentation/web-api). Each person deploys their own copy on Cloudflare Workers Free with their own Spotify app, and adds it as a custom connector in Claude (claude.ai, desktop, mobile), ChatGPT, or a local MCP client such as Claude Code.

You ask in the chat ("play something by Nina Simone on the living room speaker", "skip this", "volume to 30", "what's next in the queue?") and the assistant calls the tools.

> [!NOTE]
> This is an unofficial, community project. It is not affiliated with, endorsed by or supported by Spotify AB. Controlling playback needs **Spotify Premium**.

## Tools

| Tool | What it does |
|---|---|
| `get_playback` | What is playing: track or episode, progress, device, volume, shuffle, repeat, context |
| `play` | Resume, or play a URI or `open.spotify.com` link: a track or episode alone, an album, playlist, artist or show as a context (with `offset`), or a list of `uris`; optional `position_ms` |
| `pause`, `next_track`, `previous_track` | Basic transport |
| `seek` | Jump to a position, in ms |
| `set_volume` | 0–100 |
| `set_shuffle`, `set_repeat` | Shuffle on/off; repeat `track`, `context` or `off` |
| `list_devices` | Available devices with id, type, volume, and which is active |
| `transfer_playback` | Move playback to another device, playing or not |
| `add_to_queue`, `get_queue` | Queue a track or episode; see what is next |
| `search` | Catalog search (tracks, albums, artists, playlists, shows, episodes) that returns URIs for `play` |

Every player tool takes an optional `device_id`. Reads are marked read-only; player commands are marked non-destructive, so clients can let them run without asking each time.

## How it works

- **Connect:** your client opens `/authorize` on the Worker, where you enter your single-use owner token before signing in to Spotify. Spotify returns to `/callback`; the Worker swaps the code for tokens and finishes the OAuth flow with your client. Only redirects to `claude.ai`, `claude.com`, `chatgpt.com`, or loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) can receive a code.
- **Scopes:** `user-read-playback-state`, `user-modify-playback-state`, `user-read-currently-playing`. Nothing else: the connector cannot read or change your library or playlists.
- **Tokens:** the Spotify access and refresh tokens live inside the OAuth grant in Workers KV, encrypted by [`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) with a key derived from the token your client holds. The Worker issues access tokens that expire just before Spotify's, so each client refresh also refreshes the Spotify token. A connection lasts while it is used: each refresh extends it by 90 days.
- **Who can connect:** in Development Mode, Spotify only lets the users you add under **User Management** sign in to your app. For a stricter list, set `ALLOWED_SPOTIFY_USERS` to Spotify user IDs.
- **Errors:** Spotify's answers come back as plain messages the assistant can act on ("No active Spotify device… call list_devices", "Premium is required", rate limits with the retry time).

## Self-host

You need a Cloudflare account (Workers Free is enough), a Spotify **Premium** account, and Node.js 22+. No domain needed: the Worker runs on `workers.dev`.

### 1. Create the Spotify app

1. Open the [Spotify developer dashboard](https://developer.spotify.com/dashboard) and click **Create app**.
2. Name and description: anything. **Which API/SDKs**: Web API.
3. **Redirect URI:** `https://spotify-mcp.<your-subdomain>.workers.dev/callback`. Your `workers.dev` subdomain is in the Cloudflare dashboard under **Workers & Pages** (right side). If you rename the Worker in `wrangler.jsonc`, use that name instead of `spotify-mcp`.
4. Save, then open **Settings** and copy the **Client ID** and **Client secret**.
5. Under **User Management**, add the name and Spotify e-mail of every account that will connect (yours too).

> [!IMPORTANT]
> Since February 2026, Development Mode apps need the app owner to have Premium, allow 5 users per app and one Development Mode app per developer, and `search` returns at most 10 results per type. See Spotify's [migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide).

### 2. Configure and test

```sh
git clone https://github.com/<you>/spotify-mcp.git   # your fork
cd spotify-mcp
npm ci
cp .dev.vars.example .dev.vars   # test-only values
npm test                         # workerd tests against a simulated Spotify
```

In `wrangler.jsonc`, set `MCP_RESOURCE` to `https://spotify-mcp.<your-subdomain>.workers.dev/mcp`. It must have the same origin as the Redirect URI.

### 3. Deploy

```bash
npx wrangler login
npx wrangler deploy                              # creates the Worker and the OAUTH_KV namespace
npx wrangler secret put SPOTIFY_CLIENT_ID        # paste the Client ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET    # paste the Client secret
# Generate a random token in a password manager, then paste it at the hidden prompt (Bash).
read -rs -p "Owner token: " TOKEN
printf %s "$TOKEN" | shasum -a 256 | cut -d" " -f1 | npx wrangler secret put OWNER_TOKEN_SHA256
unset TOKEN
```

Open `https://spotify-mcp.<your-subdomain>.workers.dev/`: it shows the connector URL.

### Single-use enrollment

Enter the original token on the consent page. The first authorization code exchange closes registration,
consent and callback routes. Existing refresh tokens keep working. To allow one more
connection, set a fresh digest. Removing the secret closes enrollment immediately.
Rotating or removing it does not revoke existing clients.

### 4. Connect

- **Claude (claude.ai, desktop, mobile):** Settings → Connectors → **Add custom connector**, URL `https://spotify-mcp.<your-subdomain>.workers.dev/mcp`. Click **Connect**, enter the owner token on your Worker, then sign in to Spotify.
- **Claude Code:** `claude mcp add --transport http spotify https://spotify-mcp.<your-subdomain>.workers.dev/mcp`, then `/mcp` to sign in.
- **ChatGPT:** add a custom MCP connector at [ChatGPT Plugins](https://chatgpt.com/plugins) with the same URL and OAuth dynamic registration. Enter the owner token only on your Worker.

Spotify must be open on at least one device (phone, computer, speaker) for playback commands to have a target.

### Custom domain (optional)

Set `"workers_dev": false`, add `"routes": [{ "pattern": "spotify.example.com", "custom_domain": true }]`, change `MCP_RESOURCE` and the Spotify Redirect URI to that domain, and deploy again.

## Updates

Deploy the updated code to the same Worker. Keep its MCP URL, Spotify app,
OAuth KV namespace and Enrollment Durable Object binding. Code updates preserve
existing grants and the enrollment lock. Reconnect if authorization expires,
is revoked or you request new Spotify permissions.

## Shut down

1. Remove the app's access in Spotify: **Account → Manage apps**.
2. Disconnect the connector in your clients.
3. Optionally, delete the Worker and the app in the Spotify dashboard.

## Development

```sh
npm run typecheck   # generates worker-configuration.d.ts, then tsc
npm test            # vitest in workerd; Spotify is simulated in test/fake-spotify.ts
npm run build       # wrangler dry run
```

| Path | What it holds |
|---|---|
| `src/index.ts` | Worker entry: OAuth provider, token refresh, MCP endpoint |
| `src/auth.ts` | `/authorize` consent page, Spotify sign-in and `/callback` |
| `src/mcp.ts` | MCP tools and their schemas |
| `src/spotify.ts` | Spotify Web API client, token exchange, URI parsing |
| `test/` | Tests and the simulated Spotify |

Read [CONTRIBUTING.md](CONTRIBUTING.md) before a pull request. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Security

The Worker holds Spotify tokens that can control your playback. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue.

## License

[MIT](LICENSE)
