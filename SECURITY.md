# Security policy

This server holds Spotify tokens that control its owner's playback, so security reports get priority.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through [GitHub's private vulnerability reporting](https://github.com/paulorsv01/spotify-mcp/security/advisories/new).

Include what an attacker needs, what they can reach, and the steps to reproduce. Never include real tokens or client secrets; a reproduction against `test/fake-spotify.ts` is ideal.

This is a volunteer project. You should get a first answer within 7 days.

## Supported versions

Only the latest commit on `main` is supported. Self-hosters should redeploy from `main` after a security fix.

## What is in scope

- Getting an OAuth code or token to a redirect outside the allowed hosts
- Completing the Spotify sign-in in another person's browser (state or consent binding)
- Reading stored Spotify tokens from outside the OAuth grant
- Connecting with a Spotify account outside `ALLOWED_SPOTIFY_USERS` when it is set

Out of scope: Spotify's and Cloudflare's own services, and attacks that need the owner's Cloudflare or Spotify developer account.

## For self-hosters

- Keep `SPOTIFY_CLIENT_SECRET` only in `wrangler secret`. If it leaks, rotate it in the Spotify dashboard and set the new one.
- To cut every connection, remove the app in **Spotify → Account → Manage apps**.
