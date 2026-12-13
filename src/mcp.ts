import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { type Fetcher, normalizeUri, SpotifyClient, SpotifyError, type SpotifyProps } from "./spotify";

export const VERSION = "0.1.0";

// Every tool states all three hints, so clients can decide which calls need
// approval. Player commands change what plays on the owner's devices but
// cannot lose data, so none is destructive.
export const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
export const CONTROL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (error: string) => ({ ...text(error), isError: true });
const json = (value: unknown) => text(JSON.stringify(value, null, 2));

type Item = {
  name?: string;
  uri?: string;
  duration_ms?: number;
  artists?: { name: string }[];
  album?: { name?: string };
  show?: { name?: string };
};

type Device = { id: string | null; name: string; type: string; is_active: boolean; is_restricted: boolean; volume_percent: number | null; supports_volume?: boolean };

const formatItem = (item: Item | null | undefined) =>
  item
    ? {
        name: item.name,
        uri: item.uri,
        ...(item.artists ? { artists: item.artists.map((a) => a.name) } : {}),
        ...(item.album?.name ? { album: item.album.name } : {}),
        ...(item.show?.name ? { show: item.show.name } : {}),
        duration_ms: item.duration_ms,
      }
    : null;

const formatDevice = (d: Device) => ({
  id: d.id,
  name: d.name,
  type: d.type,
  active: d.is_active,
  volume_percent: d.volume_percent,
  ...(d.is_restricted ? { restricted: true } : {}),
  ...(d.supports_volume === false ? { supports_volume: false } : {}),
});

/** Resolves the Spotify client for the current MCP request. Tests pass their own. */
export type ClientFactory = () => SpotifyClient;

export function defaultClient(fetcher: Fetcher = fetch): ClientFactory {
  return () => {
    const props = getMcpAuthContext()?.props as SpotifyProps | undefined;
    if (!props?.accessToken) throw new SpotifyError("Not connected to Spotify. Reconnect the connector.", 401);
    return new SpotifyClient(props, { clientId: env.SPOTIFY_CLIENT_ID, clientSecret: env.SPOTIFY_CLIENT_SECRET }, fetcher);
  };
}

const deviceId = z.string().min(1).max(100).optional().describe("Target device id from list_devices; defaults to the active device");

export function createServer(clientFactory: ClientFactory = defaultClient()): McpServer {
  const server = new McpServer(
    { name: "spotify", title: "Spotify", version: VERSION },
    {
      instructions:
        "Controls the owner's Spotify playback (Premium required). Call get_playback to see what is playing and on which device. " +
        "If a command fails with no active device, call list_devices and pass a device_id, or use transfer_playback. " +
        "To play something by name, call search first and pass the result's uri to play.",
    },
  );

  // Wraps a handler so Spotify errors come back as tool errors the model can read.
  const run =
    <A>(handler: (client: SpotifyClient, args: A) => Promise<ReturnType<typeof text>>) =>
    async (args: A) => {
      try {
        return await handler(clientFactory(), args);
      } catch (error) {
        if (error instanceof SpotifyError) return failure(error.message);
        throw error;
      }
    };

  server.registerTool(
    "get_playback",
    {
      title: "Get playback",
      description: "What is playing now: track or episode, progress, device, volume, shuffle, repeat and the playing context (album or playlist).",
      annotations: READ,
    },
    run(async (client) => {
      const state = await client.request<{
        is_playing: boolean;
        progress_ms: number | null;
        shuffle_state: boolean;
        repeat_state: string;
        currently_playing_type: string;
        device: Device;
        item: Item | null;
        context: { type: string; uri: string } | null;
      }>("GET", "/me/player", { query: { additional_types: "track,episode" } });
      if (!state) return text("Nothing is playing and no device is active.");
      return json({
        is_playing: state.is_playing,
        item: formatItem(state.item),
        type: state.currently_playing_type,
        progress_ms: state.progress_ms,
        context: state.context ? { type: state.context.type, uri: state.context.uri } : null,
        device: formatDevice(state.device),
        shuffle: state.shuffle_state,
        repeat: state.repeat_state,
      });
    }),
  );

  server.registerTool(
    "play",
    {
      title: "Play",
      description:
        "Resumes playback, or starts something new. uri: one spotify:<type>:<id> or open.spotify.com link; a track or episode plays alone, " +
        "an album, playlist, artist or show plays as a context. uris: several tracks or episodes to play in order. " +
        "offset: position in the album or playlist to start at (0-based). position_ms: where to start in the first item.",
      inputSchema: z.object({
        uri: z.string().max(300).optional(),
        uris: z.array(z.string().max(300)).min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        position_ms: z.number().int().min(0).optional(),
        device_id: deviceId,
      }),
      annotations: CONTROL,
    },
    run(async (client, { uri, uris, offset, position_ms, device_id }) => {
      if (uri && uris) return failure("Pass either uri or uris, not both.");
      let body: Record<string, unknown> | undefined;
      let label = "Resumed playback";
      if (uris) {
        const list = uris.map((u) => normalizeUri(u));
        const bad = list.find((u) => u.type !== "track" && u.type !== "episode");
        if (bad) return failure(`uris takes only tracks and episodes; ${bad.uri} is a ${bad.type}. Pass it as uri instead.`);
        body = { uris: list.map((u) => u.uri) };
        label = `Playing ${list.length} item${list.length === 1 ? "" : "s"}`;
      } else if (uri) {
        const target = normalizeUri(uri);
        body = target.type === "track" || target.type === "episode" ? { uris: [target.uri] } : { context_uri: target.uri };
        label = `Playing ${target.uri}`;
      }
      if (offset !== undefined) {
        if (!body?.context_uri) return failure("offset works only with an album, playlist or show uri.");
        body.offset = { position: offset };
      }
      if (position_ms !== undefined) body = { ...body, position_ms };
      await client.request("PUT", "/me/player/play", { query: { device_id }, body });
      return text(`${label}.`);
    }),
  );

  server.registerTool(
    "pause",
    { title: "Pause", description: "Pauses playback.", inputSchema: z.object({ device_id: deviceId }), annotations: CONTROL },
    run(async (client, { device_id }) => {
      await client.request("PUT", "/me/player/pause", { query: { device_id } });
      return text("Paused.");
    }),
  );

  server.registerTool(
    "next_track",
    { title: "Next track", description: "Skips to the next item in the queue.", inputSchema: z.object({ device_id: deviceId }), annotations: CONTROL },
    run(async (client, { device_id }) => {
      await client.request("POST", "/me/player/next", { query: { device_id } });
      return text("Skipped to the next item.");
    }),
  );

  server.registerTool(
    "previous_track",
    {
      title: "Previous track",
      description: "Goes back to the previous item. Spotify restarts the current item instead when it has played for a few seconds.",
      inputSchema: z.object({ device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { device_id }) => {
      await client.request("POST", "/me/player/previous", { query: { device_id } });
      return text("Went back.");
    }),
  );

  server.registerTool(
    "seek",
    {
      title: "Seek",
      description: "Jumps to a position in the current item, in milliseconds (90 s = 90000). Past the end skips to the next item.",
      inputSchema: z.object({ position_ms: z.number().int().min(0), device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { position_ms, device_id }) => {
      await client.request("PUT", "/me/player/seek", { query: { position_ms, device_id } });
      return text(`Moved to ${Math.floor(position_ms / 60000)}:${String(Math.floor((position_ms % 60000) / 1000)).padStart(2, "0")}.`);
    }),
  );

  server.registerTool(
    "set_volume",
    {
      title: "Set volume",
      description: "Sets the device volume from 0 to 100. Some devices (most phones) do not accept remote volume.",
      inputSchema: z.object({ volume_percent: z.number().int().min(0).max(100), device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { volume_percent, device_id }) => {
      await client.request("PUT", "/me/player/volume", { query: { volume_percent, device_id } });
      return text(`Volume set to ${volume_percent}%.`);
    }),
  );

  server.registerTool(
    "set_shuffle",
    {
      title: "Set shuffle",
      description: "Turns shuffle on or off.",
      inputSchema: z.object({ state: z.boolean(), device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { state, device_id }) => {
      await client.request("PUT", "/me/player/shuffle", { query: { state, device_id } });
      return text(`Shuffle ${state ? "on" : "off"}.`);
    }),
  );

  server.registerTool(
    "set_repeat",
    {
      title: "Set repeat",
      description: "Sets repeat: track repeats the current item, context repeats the album or playlist, off turns it off.",
      inputSchema: z.object({ state: z.enum(["track", "context", "off"]), device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { state, device_id }) => {
      await client.request("PUT", "/me/player/repeat", { query: { state, device_id } });
      return text(`Repeat set to ${state}.`);
    }),
  );

  server.registerTool(
    "list_devices",
    {
      title: "List devices",
      description: "Spotify devices available now (phones, computers, speakers, TVs), with id, type, volume and which one is active.",
      annotations: READ,
    },
    run(async (client) => {
      const data = await client.request<{ devices: Device[] }>("GET", "/me/player/devices");
      const devices = (data?.devices ?? []).map(formatDevice);
      if (!devices.length) return text("No devices available. Open Spotify on a device signed in to this account.");
      return json(devices);
    }),
  );

  server.registerTool(
    "transfer_playback",
    {
      title: "Transfer playback",
      description: "Moves playback to another device from list_devices. play: true starts playing there; false keeps the current play or pause state.",
      inputSchema: z.object({ device_id: z.string().min(1).max(100), play: z.boolean().default(true) }),
      annotations: CONTROL,
    },
    run(async (client, { device_id, play }) => {
      await client.request("PUT", "/me/player", { body: { device_ids: [device_id], play } });
      return text(`Playback moved to device ${device_id}.`);
    }),
  );

  server.registerTool(
    "add_to_queue",
    {
      title: "Add to queue",
      description: "Adds a track or episode (spotify URI or open.spotify.com link) to the end of the queue.",
      inputSchema: z.object({ uri: z.string().max(300), device_id: deviceId }),
      annotations: CONTROL,
    },
    run(async (client, { uri, device_id }) => {
      const target = normalizeUri(uri);
      if (target.type !== "track" && target.type !== "episode") {
        return failure(`Only tracks and episodes can be queued; ${target.uri} is a ${target.type}.`);
      }
      await client.request("POST", "/me/player/queue", { query: { uri: target.uri, device_id } });
      return text(`Added ${target.uri} to the queue.`);
    }),
  );

  server.registerTool(
    "get_queue",
    {
      title: "Get queue",
      description: "The item playing now and the next items in the queue.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
      annotations: READ,
    },
    run(async (client, { limit }) => {
      const data = await client.request<{ currently_playing: Item | null; queue: Item[] }>("GET", "/me/player/queue");
      return json({ currently_playing: formatItem(data?.currently_playing), queue: (data?.queue ?? []).slice(0, limit).map(formatItem) });
    }),
  );

  server.registerTool(
    "search",
    {
      title: "Search",
      description:
        "Searches the Spotify catalog and returns names and URIs to pass to play or add_to_queue. " +
        "Supports field filters in query, such as artist:, album:, track:, year:. Development Mode apps return at most 10 results per type.",
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        types: z.array(z.enum(["track", "album", "artist", "playlist", "show", "episode"])).min(1).default(["track"]),
        limit: z.number().int().min(1).max(10).default(5),
        market: z.string().regex(/^[A-Z]{2}$/).optional().describe("ISO 3166-1 alpha-2 country code; defaults to the account's country"),
      }),
      annotations: READ,
    },
    run(async (client, { query, types, limit, market }) => {
      type Page = { items: (Item & { owner?: { display_name?: string }; publisher?: string; release_date?: string } | null)[] };
      const data = await client.request<Record<string, Page>>("GET", "/search", {
        query: { q: query, type: [...new Set(types)].join(","), limit, market: market ?? "from_token" },
      });
      const result: Record<string, unknown[]> = {};
      for (const type of types) {
        const page = data?.[`${type}s`];
        result[`${type}s`] = (page?.items ?? [])
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .map((item) => ({
            ...formatItem(item),
            ...(item.owner?.display_name ? { owner: item.owner.display_name } : {}),
            ...(item.publisher ? { publisher: item.publisher } : {}),
            ...(item.release_date ? { release_date: item.release_date } : {}),
          }));
      }
      return json(result);
    }),
  );

  return server;
}
