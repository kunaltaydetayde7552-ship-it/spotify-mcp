# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Explain insufficient Spotify scope errors separately from Premium playback restrictions.

## [0.1.0] - 2026-12-13

First public release, under the MIT license.

### Added

- Remote MCP server on Cloudflare Workers Free that controls Spotify playback with the owner's own Spotify app.
- OAuth for MCP clients (claude.ai, ChatGPT, loopback CLIs) chained to Spotify sign-in, with Spotify token refresh on every client refresh.
- Tools: `get_playback`, `play` (resume, URI or link, context with offset, list of URIs), `pause`, `next_track`, `previous_track`, `seek`, `set_volume`, `set_shuffle`, `set_repeat`, `list_devices`, `transfer_playback`, `add_to_queue`, `get_queue`, `search`.
- Optional `ALLOWED_SPOTIFY_USERS` allowlist.
- Tests against a simulated Spotify, CI, self-hosting guide, contributing guide and security policy.

[Unreleased]: https://github.com/paulorsv01/spotify-mcp/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/paulorsv01/spotify-mcp/releases/tag/v0.1.0
