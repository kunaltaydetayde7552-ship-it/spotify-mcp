import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/mcp";
import { normalizeUri, SpotifyClient, type SpotifyProps } from "../src/spotify";
import { fakeSpotify } from "./fake-spotify";

const creds = { clientId: "test-client-id", clientSecret: "test-client-secret" };
const props = (over: Partial<SpotifyProps> = {}): SpotifyProps => ({
  userId: "test-user",
  displayName: "Test User",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: Date.now() + 3_600_000,
  ...over,
});

async function connect(spotify = fakeSpotify(), p = props()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(() => new SpotifyClient(p, creds, spotify.fetcher)).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError ?? false };
  };
  return { client, call, spotify };
}

describe("tools", () => {
  it("cover the playback surface and state all three hints", async () => {
    const { tools } = await (await connect()).client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_to_queue", "get_playback", "get_queue", "list_devices", "next_track", "pause", "play",
      "previous_track", "search", "seek", "set_repeat", "set_shuffle", "set_volume", "transfer_playback",
    ]);
    for (const tool of tools) {
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe("boolean");
    }
    const reads = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
    expect(reads).toEqual(["get_playback", "get_queue", "list_devices", "search"]);
  });
});

describe("playback", () => {
  it("calls fetch without binding it to the Spotify client, as required by Workers", async () => {
    const client = new SpotifyClient(props(), creds, async function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Response.json({ devices: [] });
    });
    expect(await client.request("GET", "/me/player/devices")).toEqual({ devices: [] });
  });

  it("summarizes the current state", async () => {
    const { call } = await connect();
    const out = JSON.parse((await call("get_playback")).text);
    expect(out).toMatchObject({ is_playing: true, item: { name: "Song", artists: ["Artist"] }, device: { id: "dev-1", active: true }, repeat: "off" });
  });

  it("plays a track link as uris and an album as context, with offset", async () => {
    const { call, spotify } = await connect();
    await call("play", { uri: "https://open.spotify.com/intl-pt/track/4uLU6hMCjMI75M1A2tKUQC?si=abc" });
    await call("play", { uri: "spotify:album:1DFixLWuPkv3KT3TnV35m3", offset: 2, device_id: "dev-1" });
    const [first, second] = spotify.playerCalls();
    expect(first!.body).toEqual({ uris: ["spotify:track:4uLU6hMCjMI75M1A2tKUQC"] });
    expect(second!.body).toEqual({ context_uri: "spotify:album:1DFixLWuPkv3KT3TnV35m3", offset: { position: 2 } });
    expect(second!.url.searchParams.get("device_id")).toBe("dev-1");
  });

  it("resumes with no body and refuses offset without a context", async () => {
    const { call, spotify } = await connect();
    expect((await call("play")).text).toBe("Resumed playback.");
    expect(spotify.playerCalls()[0]!.body).toBeUndefined();
    expect((await call("play", { uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC", offset: 1 })).isError).toBe(true);
  });

  it("sends the simple commands to the right endpoints", async () => {
    const { call, spotify } = await connect();
    await call("pause");
    await call("next_track");
    await call("previous_track");
    await call("seek", { position_ms: 90000 });
    await call("set_volume", { volume_percent: 30 });
    await call("set_shuffle", { state: true });
    await call("set_repeat", { state: "context" });
    await call("transfer_playback", { device_id: "dev-2" });
    await call("add_to_queue", { uri: "spotify:track:0VjIjW4GlUZAMYd2vXMi3b" });
    const seen = spotify.playerCalls().map((c) => `${c.method} ${c.url.pathname}?${c.url.searchParams}`);
    expect(seen).toEqual([
      "PUT /v1/me/player/pause?",
      "POST /v1/me/player/next?",
      "POST /v1/me/player/previous?",
      "PUT /v1/me/player/seek?position_ms=90000",
      "PUT /v1/me/player/volume?volume_percent=30",
      "PUT /v1/me/player/shuffle?state=true",
      "PUT /v1/me/player/repeat?state=context",
      "PUT /v1/me/player?",
      "POST /v1/me/player/queue?uri=spotify%3Atrack%3A0VjIjW4GlUZAMYd2vXMi3b",
    ]);
    expect(spotify.playerCalls()[7]!.body).toEqual({ device_ids: ["dev-2"], play: true });
  });

  it("explains a missing device instead of failing silently", async () => {
    const { call } = await connect(fakeSpotify({ activeDevice: false }));
    const out = await call("pause");
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/No active Spotify device.*list_devices/);
    expect((await call("get_playback")).text).toMatch(/Nothing is playing/);
  });

  it("reports Spotify's refusals", async () => {
    const { call } = await connect();
    const out = await call("set_volume", { volume_percent: 10, device_id: "phone" });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/refused/);
  });

  it("lists devices, queue and search results", async () => {
    const { call, spotify } = await connect();
    expect(JSON.parse((await call("list_devices")).text)[0]).toMatchObject({ id: "dev-1", name: "Laptop" });
    expect(JSON.parse((await call("get_queue")).text).queue).toHaveLength(1);
    const found = JSON.parse((await call("search", { query: "artist:Band", limit: 3 })).text);
    expect(found.tracks).toEqual([{ name: "Found", uri: "spotify:track:0VjIjW4GlUZAMYd2vXMi3b", artists: ["Band"], album: "LP", duration_ms: 1 }]);
    const search = spotify.playerCalls().at(-1)!.url;
    expect(Object.fromEntries(search.searchParams)).toEqual({ q: "artist:Band", type: "track", limit: "3" });
    await call("search", { query: "artist:Band", market: "BR" });
    expect(spotify.playerCalls().at(-1)!.url.searchParams.get("market")).toBe("BR");
  });

  it("explains insufficient search scope separately from Premium and unknown 403s", async () => {
    const scope = await connect(fakeSpotify({ searchDenied: "scope" }));
    const scopeError = await scope.call("search", { query: "artist:Band" });
    expect(scopeError.isError).toBe(true);
    expect(scopeError.text).toMatch(/denied the search request.*required scope.*reconnect/i);
    expect(scopeError.text).not.toMatch(/Premium/);

    const premium = await connect(fakeSpotify({ searchDenied: "premium" }));
    const premiumError = await premium.call("search", { query: "artist:Band" });
    expect(premiumError.text).toBe("Spotify Premium is required to control playback.");

    const unknown = await connect(fakeSpotify({ searchDenied: "unknown" }));
    const unknownError = await unknown.call("search", { query: "artist:Band" });
    expect(unknownError.text).toMatch(/Development Mode app only works/);
  });
});

describe("tokens", () => {
  it("refreshes an expired token before calling", async () => {
    const spotify = fakeSpotify();
    const { call } = await connect(spotify, props({ expiresAt: Date.now() - 1 }));
    await call("pause");
    expect(spotify.calls[0]!.url.href).toBe("https://accounts.spotify.com/api/token");
    expect(spotify.calls[1]!.auth).not.toBe("Bearer access-1");
  });

  it("retries once after a 401", async () => {
    const spotify = fakeSpotify({ expireFirstToken: true });
    const { call } = await connect(spotify);
    expect((await call("pause")).isError).toBe(false);
    expect(spotify.calls.map((c) => c.url.pathname)).toEqual(["/v1/me/player/pause", "/api/token", "/v1/me/player/pause"]);
  });

  it("tells the user to reconnect when the refresh token is revoked", async () => {
    const { call } = await connect(fakeSpotify(), props({ expiresAt: 0, refreshToken: "revoked" }));
    const out = await call("pause");
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/Refresh token revoked/);
  });
});

describe("normalizeUri", () => {
  it("accepts URIs and links, and rejects anything else", () => {
    expect(normalizeUri("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")).toEqual({ uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M", type: "playlist" });
    expect(normalizeUri("https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk")).toEqual({ uri: "spotify:episode:4rOoJ6Egrf8K2IrywzwOMk", type: "episode" });
    expect(() => normalizeUri("https://evil.example/track/4uLU6hMCjMI75M1A2tKUQC")).toThrow();
    expect(() => normalizeUri("spotify:track:short")).toThrow();
  });
});
