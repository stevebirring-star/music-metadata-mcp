#!/usr/bin/env node
/**
 * music-metadata-mcp
 * MCP server for the Music Metadata API (https://freqblog.com/)
 *
 * Exposes BPM, key, mood, genre and 20+ more fields per track through 23 MCP tools.
 * Drop-in replacement for Spotify audio-features in AI workflows.
 *
 * Usage:
 *   npx music-metadata-mcp --api-key=fb_live_...
 *   MUSIC_API_KEY=fb_live_... npx music-metadata-mcp
 *
 * Add to Claude Desktop (~/.claude/claude_desktop_config.json):
 *   {
 *     "mcpServers": {
 *       "music-metadata": {
 *         "command": "npx",
 *         "args": ["music-metadata-mcp", "--api-key=fb_live_YOUR_KEY"]
 *       }
 *     }
 *   }
 */

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Version is read from package.json, never hardcoded. It WAS hardcoded in two places
// and drifted: package.json (and the published npm tarball) said 2.16.1 while the
// server advertised 2.16.0 to every client and printed it on stderr. A version a
// client cannot trust is worse than no version, and nothing here would have caught it
// — so there is now exactly one place to change. npm always ships package.json in the
// tarball regardless of the `files` allowlist, so this resolves for installed users too.
const PKG_VERSION = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).version;

// ── Config ───────────────────────────────────────────────────────────────────

const API_KEY =
  process.env.MUSIC_API_KEY ||
  process.argv.find((a) => a.startsWith("--api-key="))?.split("=").slice(1).join("=") ||
  "";

const BASE_URL =
  process.env.MUSIC_API_URL || "https://api.freqblog.com";

if (!API_KEY) {
  process.stderr.write(
    "[music-metadata-mcp] Error: no API key set.\n" +
    "Pass --api-key=fb_live_... or set MUSIC_API_KEY env var.\n" +
    "Get a free key at https://freqblog.com/#pricing\n"
  );
  process.exit(1);
}

// ── HTTP helper ───────────────────────────────────────────────────────────────

async function apiGet(path) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-Api-Key": API_KEY },
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { const b = await res.json(); detail = (b.detail || detail) + (b.hint ? ` Hint: ${b.hint}` : ""); } catch (_) {}
    throw new Error(detail);
  }
  return res.json();
}

async function apiPost(path, body) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "X-Api-Key": API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { const b = await res.json(); detail = (b.detail || detail) + (b.hint ? ` Hint: ${b.hint}` : ""); } catch (_) {}
    throw new Error(detail);
  }
  return res.json();
}

async function apiGetText(path) {
  // For endpoints that return text/csv/SVG/XML rather than JSON.
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-Api-Key": API_KEY },
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { const b = await res.json(); detail = (b.detail || detail) + (b.hint ? ` Hint: ${b.hint}` : ""); } catch (_) {}
    throw new Error(detail);
  }
  return res.text();
}

async function apiGetRedirect(path) {
  // For endpoints that 302-redirect (e.g. /track/{id}/artwork). We want the
  // resolved URL string, not the bytes — return the Location header.
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-Api-Key": API_KEY },
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    return res.headers.get("location");
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { const b = await res.json(); detail = (b.detail || detail) + (b.hint ? ` Hint: ${b.hint}` : ""); } catch (_) {}
    throw new Error(detail);
  }
  // Endpoint didn't redirect — body should still be useful.
  return res.text();
}

function text(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function plain(content) {
  return { content: [{ type: "text", text: String(content) }] };
}

// Attributes get_recommendations can bound (min/max) or prefer (target). MUST stay in
// step with app/recommend.py TUNABLE_ATTRIBUTES on the API side — the API 400s on
// anything else, and this list is what lets us say so before spending the call.
const TUNABLE_ATTRIBUTES = [
  "acousticness", "danceability", "duration_ms", "energy",
  "loudness", "tempo", "valence",
];  // `liveness` + `speechiness` retired 2026-09-26, `instrumentalness` 2026-09-27 (API
    // returns them as null for catalogue tracks; 400s as a tunable)

// ── Server ────────────────────────────────────────────────────────────────────

const server = new McpServer(
  { name: "music-metadata", version: PKG_VERSION },
  {
    capabilities: { tools: {} },
    instructions:
      "Music metadata, recognition, recommendation and DJ-tooling endpoints for the FreqBlog API.\n\n" +
      "PRIMARY: lookup_track (audio features by name, ISRC, MBID, or Spotify ID), search_tracks (full-text search), " +
      "find_similar_tracks (acoustic recommendation engine; one seed or up to 10), search_by_description (plain-language search: 'melancholic piano, slow'), get_recommendations (Spotify " +
      "/recommendations replacement — genre-aware blend of up to 5 seed tracks), get_related_artists " +
      "(Spotify related-artists replacement — derived artist graph).\n\n" +
      "DJ: build_radio_playlist (harmonic + BPM-continuity walk), export_playlist " +
      "(Rekordbox/M3U/cuesheet), country_chart (live national charts), harmonic_keys " +
      "(Camelot wheel adjacency).\n\n" +
      "SET FLOW (the differentiator — pairwise transition scoring + whole-set ordering): " +
      "score_transition (how well track A mixes into track B, 0-100), suggest_next_track " +
      "(ranked next-track picks for a seed), build_setlist (order a crate into a beat-matched " +
      "energy arc). Chain build_setlist -> export_playlist to drop straight into Rekordbox/Serato.\n\n" +
      "FILTER + BROWSE: discover_tracks (tempo + key + genre + year + audio-feature filters in one " +
      "search, no seed needed), find_tracks_by_bpm, find_tracks_by_key, find_artist_tracks, " +
      "list_genres, tracks_in_genre.\n\n" +
      "EXTRAS: track_lyrics (availability + LRClib link, no text), track_artwork_url (cover art), " +
      "track_waveform_svg (waveform render), track_embedding (numeric vector for ML), " +
      "tag_track (compact, honestly-labelled tag list — a tag-shaped projection of lookup_track, " +
      "each tag carrying its confidence + provenance).\n\n" +
      "BATCH: bulk_lookup (up to 50 tracks processed per call, by name or ISRC; over-cap or " +
      "malformed items come back skipped, never failing the batch).",
  }
);

// ── Tool: lookup_track ────────────────────────────────────────────────────────

server.registerTool(
  "lookup_track",
  {
    title: "Look Up Track Audio Features",
    annotations: { title: "Look Up Track Audio Features", readOnlyHint: true, openWorldHint: true },
    description:
      "Look up audio features for a track — BPM, musical key, mood, genre, danceability, " +
      "energy, acousticness and more (25+ fields per track) — including `chart_peak`, the best " +
      "chart position we hold (1-100, 100 = a number-one; null = none held, meaning UNKNOWN " +
      "rather than unpopular, and NOT audience size) — and `preview_loudness.integrated_lufs`, the " +
      "BS.1770 integrated loudness of the 30-second preview (often the chorus, so a little louder " +
      "than the full track). Provide AT LEAST ONE of: a track " +
      "name (optionally with artist), an ISRC, a FreqBlog catalog id (track_id — the " +
      "itunes_track_id from an earlier result; returns exactly that track), or a MusicBrainz " +
      "recording ID (mbid) — if you know several, send them all rather than choosing; they " +
      "resolve by precedence (track > isrc > track_id > mbid) and the rest are ignored. A name or ISRC miss " +
      "queues an on-demand fetch + analysis so even tracks not yet in the catalog get ingested " +
      "and returned shortly. Spotify track IDs are no longer resolved (since 2026-12-10, " +
      "Spotify's developer terms): `spotify_id` is still accepted but always misses. " +
      "Covers about 2M fully analysed tracks (instant) plus 7.5M+ via MusicBrainz + " +
      "AcousticBrainz fallback; GET /cache/stats returns the live count as " +
      "tracks_analyzed. " +
      "VALUES are FreqBlog's own (NOT on Spotify's scale): energy and valence are models of how " +
      "the preview sounds (energetic / positive), both on our own scales, so derive thresholds from our values rather than copying " +
      "Spotify-tuned ones; danceability and acousticness are the AcousticBrainz classifier " +
      "where available, else a model that listens to the preview, built on PANNs embeddings " +
      "(Kong et al. 2020, CC BY 4.0); instrumentalness is a vocal-detection model's score for the " +
      "30-second preview (not the whole track); speechiness and liveness are currently null for " +
      "catalogue tracks; time_signature is ASSUMED 4 (4/4) on every track, not measured. " +
      "KEY: treat `key` as a best guess when `key_confidence` < 0.8 (measured against musicians' " +
      "annotations: at >= 0.9 it is exact 77% / Camelot-compatible 88%). " +
      "Drop-in replacement for Spotify audio-features.",
    inputSchema: {
      track: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Track name. Supply this OR isrc OR track_id OR mbid."),
      artist: z
        .string()
        .max(200)
        .optional()
        .describe("Artist name — only used alongside `track`; improves accuracy."),
      isrc: z
        .string()
        .max(15)
        .optional()
        .describe("ISRC, e.g. USUM71900001. Matched exactly first; on a miss the recording is resolved and queued for analysis."),
      track_id: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("FreqBlog catalog id: the itunes_track_id from an earlier result (this tool, search_tracks, or the set tools). Returns exactly that track; never queues an ingest. Send it on its own — track/isrc take precedence over it."),
      mbid: z
        .string()
        .max(40)
        .optional()
        .describe("MusicBrainz recording ID (UUID). Features come straight from AcousticBrainz for that exact recording — the precise key when no ISRC exists (e.g. pre-1986 vinyl) or a name match is ambiguous. Returns no result when AcousticBrainz has no analysis for the recording."),
      spotify_id: z
        .string()
        .max(80)
        .optional()
        .describe("Spotify track ID. No longer resolved (since 2026-12-10, Spotify's developer terms) — always misses. Use `track` (+ `artist`) or `isrc` instead."),
    },
  },
  async ({ track, artist, isrc, track_id, mbid, spotify_id }) => {
    const supplied = [
      ["track", track],
      ["isrc", isrc],
      ["track_id", track_id],
      ["mbid", mbid],
      ["spotify_id", spotify_id],
    ].filter(([, v]) => v != null && String(v).length > 0);
    // ⚠ Listed in the API's PRECEDENCE order (track > isrc > track_id > mbid > spotify_id): several
    // identifiers is an ordinary shape, so take the first and ignore the rest rather than
    // rejecting. Erroring here is what broke a real integration on 2026-08-11. Only the
    // winner is forwarded, so THIS order decides what MCP users get — keep it in step with
    // music-api app/lookup_params.LOOKUP_MODE_PRECEDENCE.
    if (supplied.length === 0) {
      throw new Error(
        "Provide at least one of: track (optionally with artist), isrc, track_id, mbid, or spotify_id."
      );
    }
    const [key, value] = supplied[0];
    const params = new URLSearchParams({ [key]: String(value) });
    if (key === "track" && artist) params.set("artist", artist);
    // Auto-inline on a miss: hold the request for the on-demand ingest and get the
    // analysed track back in THIS call (HTTP 200) instead of a 202 the model would have
    // to re-poll. `track` AND `isrc` misses queue an ingest (/lookup?isrc= resolves the
    // recording to a name and queues it; its wait loop polls that name with a version
    // check) — until 2.20.3 only `track` got the wait, so an ISRC miss came back as
    // "queued, retry". The API caps the wait at 25s (< its 30s gateway timeout), returns a
    // terminal 404 if it decides mid-wait that the track has no analysable audio
    // (2026-07-30 — so the model stops instead of re-polling a verdict that won't change),
    // and falls back to a 202 if the ingest isn't ready in time. (track_id/mbid/spotify_id
    // still 404 on miss — no ingest, so no wait.)
    if (key === "track" || key === "isrc") params.set("wait", "25");
    return text(await apiGet(`/lookup?${params}`));
  }
);

// ── Tool: find_tracks_by_bpm ──────────────────────────────────────────────────

server.registerTool(
  "find_tracks_by_bpm",
  {
    title: "Find Tracks by BPM",
    annotations: { title: "Find Tracks by BPM", readOnlyHint: true, openWorldHint: true },
    description:
      "Find pre-analyzed tracks within a BPM range. " +
      "Results ordered by proximity to target BPM then by an internal catalogue ordering key (not an audience metric). " +
      "Useful for DJ set planning, workout playlist building, and tempo-matching.",
    inputSchema: {
      bpm: z
        .number()
        .min(20)
        .max(300)
        .describe("Target BPM"),
      tolerance: z
        .number()
        .min(0.5)
        .max(10)
        .default(2)
        .describe("BPM tolerance window ±BPM (default: 2)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe("Max tracks to return (default: 10)"),
    },
  },
  async ({ bpm, tolerance = 2, limit = 10 }) => {
    const params = new URLSearchParams({
      q: String(bpm),
      tolerance: String(tolerance),
      limit: String(limit),
    });
    const data = await apiGet(`/bpm?${params}`);
    return text(data);
  }
);

// ── Tool: find_tracks_by_key ──────────────────────────────────────────────────

server.registerTool(
  "find_tracks_by_key",
  {
    title: "Find Tracks by Musical Key",
    annotations: { title: "Find Tracks by Musical Key", readOnlyHint: true, openWorldHint: true },
    description:
      "Find pre-analyzed tracks in a specific musical key. " +
      "Accepts Camelot notation (e.g. '8A'), Open Key (e.g. '1m'), or key name (e.g. 'A-Minor'). " +
      "Results ordered by an internal catalogue ordering key (not an audience metric). Perfect for harmonic mixing and key-locked playlists.",
    inputSchema: {
      key: z
        .string()
        .min(1)
        .max(20)
        .describe(
          "Musical key — Camelot (8A), Open Key (1m), or name (A-Minor / F#-Major)"
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe("Max tracks to return (default: 10)"),
    },
  },
  async ({ key, limit = 10 }) => {
    const params = new URLSearchParams({ q: key, limit: String(limit) });
    const data = await apiGet(`/key?${params}`);
    return text(data);
  }
);

// ── Tool: bulk_lookup ─────────────────────────────────────────────────────────

server.registerTool(
  "bulk_lookup",
  {
    title: "Bulk Track Lookup",
    annotations: { title: "Bulk Track Lookup", readOnlyHint: true, openWorldHint: true },
    description:
      "Look up audio features for up to 50 tracks in a single request, by name and/or ISRC. " +
      "ISRC is matched exactly first (best for CJK/K-pop/niche tracks whose fuzzy name-match misses), " +
      "name as the fallback. An item may also carry track_id (the itunes_track_id from an earlier " +
      "result): it is tried before anything else and returns exactly that track. " +
      "Much faster than looping lookup_track. " +
      "One bad entry never fails the batch: items beyond the 50-per-call cap come back with " +
      "found:false and backfill_status 'over_limit', and an item missing all of track, isrc and track_id comes " +
      "back 'invalid_no_query' — neither is processed or charged. The response 'skipped' field counts " +
      "them, so split a long list into calls of <=50 and resubmit any skipped rows (up to 200 accepted per call). " +
      "Billed per item that returns features or queues an on-demand ingest; an ISRC/name with no match anywhere is free. "
      + "A track you queue and then collect costs one unit, not two — the call that collects it is free. " +
      "For a found:false item, backfill_status 'queued', 'processing' or 'deferred' means retry later; " +
      "'unavailable' is terminal (with terminal, reason and retry_after_days — treat it as a miss until then); " +
      "null means no match anywhere. " +
      "Returns found/not_found/skipped counts alongside individual results (each echoes back its isrc and track_id).",
    inputSchema: {
      tracks: z
        .array(
          z
            .object({
              track: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe(
                  "Track name. Supply this OR isrc (or both — isrc is matched first, the name is the fallback)."
                ),
              artist: z
                .string()
                .max(200)
                .optional()
                .describe("Artist name (optional, narrows the name search)"),
              isrc: z
                .string()
                .max(15)
                .optional()
                .describe(
                  "ISRC, e.g. 'USUM71900001' (hyphens optional). Matched exactly first. Supply this OR track."
                ),
              track_id: z
                .string()
                .min(1)
                .max(80)
                .optional()
                .describe(
                  "FreqBlog catalog id (the itunes_track_id from an earlier result). Tried first; returns exactly that track. If it misses, isrc then track are tried."
                ),
            })
        )
        .min(1)
        .max(200)
        .describe(
          "Array of tracks to look up by name and/or ISRC. Up to 50 are processed per call; " +
          "extra items (up to 200 accepted) and any item missing all of track, isrc and track_id " +
          "come back skipped (see the response's `skipped` count). Each item should carry `track`, " +
          "`isrc` or `track_id`."
        ),
    },
  },
  async ({ tracks }) => {
    const data = await apiPost("/bulk", tracks);
    return text(data);
  }
);

// ── Tool: search_tracks (Slice 1) ─────────────────────────────────────────────

server.registerTool(
  "search_tracks",
  {
    title: "Search Tracks",
    annotations: { title: "Search Tracks", readOnlyHint: true, openWorldHint: true },
    description:
      "Full-text search across the catalog by track / artist / album. Each hit carries " +
      "`chart_peak` (1-100, 100 = a number-one; null = no placement we hold — treat as " +
      "UNKNOWN, not unpopular; it is NOT audience size). Returns " +
      "lightweight track stubs (no audio features) ranked by FTS5 BM25 relevance " +
      "then by an internal catalogue ordering key (not an audience metric). Use this when you don't have an exact track name — pass " +
      "any tokens and we prefix-match. Then call lookup_track for full features. " +
      "Each hit carries a `seedable` boolean: only seedable:true ids can seed the " +
      "set-builder tools (recommendations / next-track / setlist / transition), " +
      "which work off the similarity index of ANALYSED tracks — about a quarter of " +
      "the catalog isn't analysed yet. Prefer the top hit with seedable:true; " +
      "seeding a seedable:false id returns 404. If you need that exact track, call " +
      "lookup_track on it first to queue analysis, then retry.",
    inputSchema: {
      q: z.string().min(1).max(200).describe("Search query (artist, track, album, or any combination)"),
      limit: z.number().int().min(1).max(50).default(10).describe("Max results (default 10)"),
    },
  },
  async ({ q, limit = 10 }) => {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return text(await apiGet(`/search?${params}`));
  }
);

// ── Tool: find_artist_tracks (Slice 1) ────────────────────────────────────────

server.registerTool(
  "find_artist_tracks",
  {
    title: "Find an Artist's Tracks",
    annotations: { title: "Find an Artist's Tracks", readOnlyHint: true, openWorldHint: true },
    description:
      "List every catalog track for an artist (case-insensitive exact match). " +
      "Paginated via limit + offset. Returns track stubs only — pair with " +
      "lookup_track or track_embedding for audio features.",
    inputSchema: {
      artist: z.string().min(1).max(200).describe("Artist name (case-insensitive exact match)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max tracks per page (default 20)"),
      offset: z.number().int().min(0).default(0).describe("Pagination offset"),
    },
  },
  async ({ artist, limit = 20, offset = 0 }) => {
    const params = new URLSearchParams({ artist, limit: String(limit), offset: String(offset) });
    return text(await apiGet(`/artist/tracks?${params}`));
  }
);

// ── Tool: list_genres (Slice 1) ───────────────────────────────────────────────

server.registerTool(
  "list_genres",
  {
    title: "List Genres",
    annotations: { title: "List Genres", readOnlyHint: true, openWorldHint: true },
    description:
      "List every distinct genre tag in the catalog with track counts. " +
      "Sorted by count descending. Use the resulting genre names with tracks_in_genre.",
    inputSchema: {
      min_count: z.number().int().min(1).default(1).describe("Minimum tracks-per-genre to include (default 1)"),
      limit: z.number().int().min(1).max(500).default(200).describe("Max genres to return"),
    },
  },
  async ({ min_count = 1, limit = 200 }) => {
    const params = new URLSearchParams({ min_count: String(min_count), limit: String(limit) });
    return text(await apiGet(`/genres?${params}`));
  }
);

// ── Tool: tracks_in_genre (Slice 1) ───────────────────────────────────────────

server.registerTool(
  "tracks_in_genre",
  {
    title: "List Tracks in a Genre",
    annotations: { title: "List Tracks in a Genre", readOnlyHint: true, openWorldHint: true },
    description:
      "List catalog tracks tagged with a specific genre. Discover available genre names " +
      "via list_genres (each entry shows its parent_genres). Set include_subgenres to also " +
      "return every subgenre of a top-level genre, e.g. latin + urbano latino, pop latino, " +
      "música mexicana. Paginated.",
    inputSchema: {
      genre: z.string().min(1).max(100).describe("Genre name (case-insensitive)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max tracks per page (default 20)"),
      offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      include_subgenres: z.boolean().default(false).describe(
        "Also include every subgenre of this genre in Apple's genre hierarchy (default false)"),
    },
  },
  async ({ genre, limit = 20, offset = 0, include_subgenres = false }) => {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (include_subgenres) params.set("include_subgenres", "true");
    return text(await apiGet(`/genres/${encodeURIComponent(genre)}/tracks?${params}`));
  }
);

// ── Tool: harmonic_keys (Slice 1) ─────────────────────────────────────────────

server.registerTool(
  "harmonic_keys",
  {
    title: "Find Harmonically Compatible Keys",
    annotations: { title: "Find Harmonically Compatible Keys", readOnlyHint: true, openWorldHint: false },
    description:
      "Pure-logic helper: given a Camelot value (e.g. 8A), return all harmonically " +
      "compatible keys. Always returns same / relative / adjacent_up / adjacent_down. " +
      "With extended=true also returns energy_boost (+7) and energy_drop (-7) for DJ key changes.",
    inputSchema: {
      camelot: z.string().min(2).max(3).describe("Camelot value e.g. '8A' or '12B'"),
      extended: z.boolean().default(false).describe("Include energy_boost/drop variants (default false)"),
    },
  },
  async ({ camelot, extended = false }) => {
    const params = new URLSearchParams({ extended: String(extended) });
    return text(await apiGet(`/key/${encodeURIComponent(camelot)}/compatible?${params}`));
  }
);

// ── Tool: track_embedding (Slice 1) ───────────────────────────────────────────

server.registerTool(
  "track_embedding",
  {
    title: "Get Track Embedding Vector",
    annotations: { title: "Get Track Embedding Vector", readOnlyHint: true, openWorldHint: true },
    description:
      "Project a track's audio features into an 18-dimensional numeric vector — for " +
      "similarity search, clustering, or feeding into your own ML model. Returns " +
      "embedding (filled with defaults for missing positions), embedding_mask " +
      "(true where real, false where filler), and fields (positional names).",
    inputSchema: {
      track_id: z.string().min(1).max(80).describe("Catalog itunes_track_id from any prior response"),
    },
  },
  async ({ track_id }) => {
    return text(await apiGet(`/track/${encodeURIComponent(track_id)}/embedding`));
  }
);

// ── Tool: discover_tracks (seedless filtered search, 2026-11-08) ─────────────
server.registerTool(
  "discover_tracks",
  {
    title: "Discover Tracks by Criteria",
    annotations: { title: "Discover Tracks by Criteria", readOnlyHint: true, openWorldHint: true },
    description:
      "Find catalog tracks by criteria with NO seed track: tempo, key, genre, release year, chart " +
      "placement and audio-feature ranges in one call — e.g. house at 122-126 BPM in 8A or its " +
      "neighbours with energy above 0.7: min={tempo:122, energy:0.7}, max={tempo:126}, key='8A', " +
      "harmonic=true, genre='house'. At least one narrowing filter is required (a tempo/feature " +
      "bound, key, mode, genre, year, release date or chart). sort='newest'/'oldest' order by full " +
      "release date; released_after + sort='newest' gives a genre's latest releases. tempo_match='half_double' also matches double/half " +
      "the tempo range (an 87 BPM track for a 174 BPM set). Returns `results` (one per recording, " +
      "each with bpm, camelot, energy, danceability, valence, acousticness, loudness_db + catalog " +
      "metadata), `total_matches` (exact up to 1,000), `next_offset`, and `filters` — what applied " +
      "and how many tracks each filter removed (`dropped_by`); if the list is short, loosen the " +
      "largest. energy/danceability/valence are on FreqBlog's own scales. Results reach a depth of " +
      "500 per query (offset + limit <= 500). Pass a result's itunes_track_id to lookup_track, " +
      "suggest_next_track or build_setlist. Costs 1 unit.",
    inputSchema: {
      min: z.record(z.string(), z.number()).optional().describe(`HARD lower bounds, e.g. {tempo:122, energy:0.7}. Attributes: ${TUNABLE_ATTRIBUTES.join(", ")}`),
      max: z.record(z.string(), z.number()).optional().describe("HARD upper bounds, e.g. {tempo:126}. Same attributes as `min`"),
      target: z.record(z.string(), z.number()).optional().describe("PREFERRED values, e.g. {energy:0.8}: nearest first, nothing removed. Same attributes as `min`"),
      tempo_match: z.enum(["exact", "half_double"]).default("exact").describe("'half_double' also matches double/half the min/max tempo range"),
      key: z.string().min(1).max(300).optional().describe("Comma list of keys: Camelot ('8A'), Open Key ('1m') or names ('A minor')"),
      harmonic: z.boolean().default(false).describe("Widen each key to its harmonically compatible keys (same, relative, +/-1 on the Camelot wheel)"),
      mode: z.enum(["major", "minor"]).optional().describe("Only major or only minor keys"),
      genre: z.string().min(1).max(500).optional().describe("Comma list of catalog genre names (see list_genres); unknown names in a list are skipped and listed in filters.ignored with close matches (only an all-unknown list is rejected)"),
      include_subgenres: z.boolean().default(false).describe("Also match every subgenre of a top-level genre"),
      min_year: z.number().int().min(1000).max(2100).optional().describe("Earliest release year"),
      max_year: z.number().int().min(1000).max(2100).optional().describe("Latest release year"),
      released_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only tracks released on or after this date (YYYY-MM-DD, inclusive), e.g. a genre's last 30 days. A track dated only to a year or month is left out unless that whole period qualifies"),
      released_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only tracks released on or before this date (YYYY-MM-DD, inclusive)"),
      explicit: z.boolean().optional().describe("true = explicit only, false = non-explicit only; omit for either"),
      charted: z.boolean().optional().describe("true = only tracks with a known chart placement (about 4% of tracks)"),
      min_chart_peak: z.number().int().min(1).max(100).optional().describe("Best chart position required, as chart_peak (100 = a number one)"),
      sort: z.enum(["chart", "newest", "oldest", "tempo", "-tempo", "energy", "-energy", "target"]).optional().describe("Order: chart (default: charted first, then newest), newest, oldest (by full release date, undated last), tempo, -tempo, energy, -energy, target (default when `target` is given)"),
      limit: z.number().int().min(1).max(50).default(20).describe("Tracks per page (default 20)"),
      offset: z.number().int().min(0).max(499).default(0).describe("Skip this many tracks (offset + limit <= 500)"),
    },
  },
  async (a) => {
    const { min, max, target, limit = 20, offset = 0 } = a;
    if (offset + limit > 500) {
      return text('{"error":"offset + limit may not exceed 500 — narrow the filters to reach further."}');
    }
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset),
      tempo_match: a.tempo_match || "exact", harmonic: String(!!a.harmonic),
      include_subgenres: String(!!a.include_subgenres) });
    for (const k of ["key", "mode", "genre", "min_year", "max_year", "released_after", "released_before", "explicit", "charted", "min_chart_peak", "sort"]) {
      if (a[k] !== undefined && a[k] !== null) params.set(k, String(a[k]));
    }
    for (const [prefix, obj] of [["min", min], ["max", max], ["target", target]]) {
      for (const [attr, value] of Object.entries(obj || {})) {
        if (!TUNABLE_ATTRIBUTES.includes(attr)) {
          return text(JSON.stringify({
            error: `${prefix}.${attr} is not a filterable attribute — it would be ignored.`,
            supported: TUNABLE_ATTRIBUTES,
          }));
        }
        params.set(`${prefix}_${attr}`, String(value));
      }
    }
    return text(await apiGet(`/discover?${params}`));
  }
);

// ── Tool: search_by_description (2026-11-08) ───────────────────────────────────

server.registerTool(
  "search_by_description",
  {
    title: "Search Tracks by Description",
    annotations: { title: "Search Tracks by Description", readOnlyHint: true, openWorldHint: true },
    description:
      "Find catalog tracks from a plain-language description of how they sound — e.g. " +
      "'melancholic piano, slow', 'dark ambient strings', 'upbeat acoustic guitar, fast'. " +
      "Understands instruments/voice (piano, guitar, acoustic guitar, violin, cello, strings, " +
      "harp, flute, sax, brass, organ, choir, a cappella, rap, 808/drum machine, orchestral), " +
      "mood (sad/melancholic, dark/eerie, angry, ambient, happy/upbeat, chill/relaxed), " +
      "character (acoustic, instrumental, with vocals, energetic, soft, danceable), tempo " +
      "(slow <= 95 BPM, mid-tempo, fast >= 125 BPM — applied as filters) and any catalog genre. " +
      "Sound words are scored from audio analysis, not titles; every word has to hold. " +
      "`description.understood` shows how each word was read and `ignored_words` lists words " +
      "that were NOT used. Each result has `match` (0-1) and a per-word `matched` breakdown. " +
      "Costs 1 unit.",
    inputSchema: {
      q: z.string().min(2).max(300).describe("The description, e.g. 'melancholic piano, slow'"),
      genre: z.string().min(1).max(500).optional().describe("Optional: only these catalog genres (comma list); unknown names in a list are skipped and listed in filters.ignored with close matches (only an all-unknown list is rejected)"),
      key: z.string().min(1).max(300).optional().describe("Optional: only these keys — Camelot ('8A'), Open Key ('1m') or names"),
      min_year: z.number().int().min(1000).max(2100).optional().describe("Optional: earliest release year"),
      max_year: z.number().int().min(1000).max(2100).optional().describe("Optional: latest release year"),
      released_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Optional: released on or after this date (YYYY-MM-DD, inclusive)"),
      released_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Optional: released on or before this date (YYYY-MM-DD, inclusive)"),
      min: z.record(z.string(), z.number()).optional().describe(`Optional HARD lower bounds, e.g. {tempo:120}. Attributes: ${TUNABLE_ATTRIBUTES.join(", ")}`),
      max: z.record(z.string(), z.number()).optional().describe("Optional HARD upper bounds, e.g. {tempo:128}"),
      limit: z.number().int().min(1).max(50).default(20).describe("Tracks per page (default 20)"),
      offset: z.number().int().min(0).max(499).default(0).describe("Skip this many tracks (offset + limit <= 500)"),
    },
  },
  async (a) => {
    const { limit = 20, offset = 0 } = a;
    if (offset + limit > 500) {
      return text('{"error":"offset + limit may not exceed 500 — add words or filters to narrow it."}');
    }
    const params = new URLSearchParams({ q: a.q, limit: String(limit), offset: String(offset) });
    for (const k of ["genre", "key", "min_year", "max_year", "released_after", "released_before"]) {
      if (a[k] !== undefined && a[k] !== null) params.set(k, String(a[k]));
    }
    for (const [prefix, obj] of [["min", a.min], ["max", a.max]]) {
      for (const [attr, value] of Object.entries(obj || {})) {
        if (!TUNABLE_ATTRIBUTES.includes(attr)) {
          return text(JSON.stringify({ error: `${prefix}.${attr} is not a filterable attribute — it would be ignored.`, supported: TUNABLE_ATTRIBUTES }));
        }
        params.set(`${prefix}_${attr}`, String(value));
      }
    }
    return text(await apiGet(`/search/description?${params}`));
  }
);

// ── Tool: find_similar_tracks (Slice 2) ───────────────────────────────────────

server.registerTool(
  "find_similar_tracks",
  {
    title: "Find Similar Tracks",
    annotations: { title: "Find Similar Tracks", readOnlyHint: true, openWorldHint: true },
    description:
      "Recommendation engine. Given a seed track id (or up to 10 seeds), return the most acoustically " +
      "similar tracks in the catalog, ranked on a blend of a PANNs audio embedding (how the " +
      "recording sounds; 80%) and cosine similarity over an 18-feature audio embedding (20%). " +
      "Use exclude_same_artist=true for cross-artist discovery feeds. " +
      "Results are one row per recording (the same track released under several " +
      "storefront ids is collapsed) and are kept in a mixable genre lane by default — " +
      "set cross_genre='allow' for pure acoustic ranking, or 'strict' for the seed's " +
      "genre family only. Each result carries `genre_relation` to the seed — 'same', " +
      "'compatible' (different but mixable family), 'cross' (unrelated), or 'unknown' (either " +
      "side has no mapped genre, so no adjustment was applied). HERE it is the value the " +
      "ranking itself uses, so it explains the order and marks where the cross-genre tail " +
      "begins; filter on it to keep only in-lane picks. `score` is that blended similarity " +
      "(top results typically ~0.7-0.97; tracks without an embedding score lower) and genre " +
      "affects ORDER: the list is not strictly score-descending and should not be re-sorted " +
      "by score. SEVERAL SEEDS: pass seed_tracks (catalog ids) and/or seed_isrcs, up to 10 in " +
      "total, instead of track_id. blend='all' (default) ranks by mean similarity to every seed — " +
      "tracks that sound like the set; blend='any' ranks by the closest seed and interleaves so " +
      "every seed is represented. Each result then carries `matched_seed` (the seed it is closest " +
      "to) and the response lists `seeds` used and `seeds_missing`. FILTERS (same as " +
      "discover_tracks): min/max bounds ({tempo:120} etc.), key (+harmonic, mode), genre " +
      "(+include_subgenres), min_year/max_year, released_after/released_before, explicit, charted, " +
      "min_chart_peak — results are " +
      "the closest-sounding tracks that pass every filter, and `filters.dropped_by` says how many " +
      "each removed. e.g. 'like these, but 120-128 BPM in 8A'. No `target` here (use " +
      "get_recommendations). Costs 1 unit however many seeds. PANNs (Kong et al., 2020) is used " +
      "under CC BY 4.0.",
    inputSchema: {
      track_id: z.string().min(1).max(80).optional().describe("Seed track id (catalog itunes_track_id). Omit when using seed_tracks / seed_isrcs"),
      seed_tracks: z.array(z.string().min(1).max(80)).min(1).max(10).optional().describe("Several seeds: catalog itunes_track_ids (up to 10 together with seed_isrcs)"),
      seed_isrcs: z.array(z.string().min(12).max(15)).min(1).max(10).optional().describe("Several seeds by ISRC (up to 10 together with seed_tracks)"),
      blend: z.enum(["all", "any"]).default("all").describe("With several seeds: 'all' (default) = sounds like the set as a whole, best when the seeds share a style; 'any' = every seed gets its own neighbours, interleaved — use it when the seeds are from different genres"),
      limit: z.number().int().min(1).max(50).default(10).describe("Max results (default 10)"),
      exclude_same_artist: z.boolean().default(false).describe("Drop tracks by the seed's artist"),
      cross_genre: z.enum(["auto", "allow", "strict"]).default("auto")
        .describe("Genre handling: auto (default, mixable lane), allow (genre-blind), strict (same genre family only)"),
      min: z.record(z.string(), z.number()).optional().describe(`Filter: HARD lower bounds, e.g. {tempo:120, energy:0.6}. Attributes: ${TUNABLE_ATTRIBUTES.join(", ")}`),
      max: z.record(z.string(), z.number()).optional().describe("Filter: HARD upper bounds, e.g. {tempo:128}. Same attributes as `min`"),
      tempo_match: z.enum(["exact", "half_double"]).optional().describe("With a tempo bound: 'half_double' also matches double/half the range"),
      key: z.string().min(1).max(300).optional().describe("Filter: comma list of keys — Camelot ('8A'), Open Key ('1m') or names ('A minor')"),
      harmonic: z.boolean().optional().describe("Widen each key to its harmonically compatible keys"),
      mode: z.enum(["major", "minor"]).optional().describe("Filter: only major or only minor keys"),
      genre: z.string().min(1).max(500).optional().describe("Filter: comma list of catalog genre names (see list_genres); unknown names in a list are skipped and listed in filters.ignored with close matches (only an all-unknown list is rejected)"),
      include_subgenres: z.boolean().optional().describe("Also match every subgenre of a top-level genre"),
      min_year: z.number().int().min(1000).max(2100).optional().describe("Filter: earliest release year"),
      max_year: z.number().int().min(1000).max(2100).optional().describe("Filter: latest release year"),
      released_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Filter: released on or after this date (YYYY-MM-DD, inclusive)"),
      released_before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Filter: released on or before this date (YYYY-MM-DD, inclusive)"),
      explicit: z.boolean().optional().describe("Filter: true = explicit only, false = non-explicit only"),
      charted: z.boolean().optional().describe("Filter: true = only tracks with a known chart placement"),
      min_chart_peak: z.number().int().min(1).max(100).optional().describe("Filter: best chart position required, as chart_peak (100 = a number one)"),
    },
  },
  async ({ track_id, seed_tracks, seed_isrcs, blend = "all", limit = 10, exclude_same_artist = false, cross_genre = "auto", ...filters }) => {
    const multi = (seed_tracks && seed_tracks.length) || (seed_isrcs && seed_isrcs.length);
    if (multi && track_id) {
      return text('{"error":"Pass either track_id (one seed) or seed_tracks / seed_isrcs (several), not both."}');
    }
    if (!multi && !track_id) {
      return text('{"error":"Provide track_id, or seed_tracks / seed_isrcs for several seeds."}');
    }
    if ((seed_tracks || []).length + (seed_isrcs || []).length > 10) {
      return text('{"error":"At most 10 seeds in total across seed_tracks and seed_isrcs."}');
    }
    const params = new URLSearchParams({
      limit: String(limit), exclude_same_artist: String(exclude_same_artist), cross_genre,
    });
    if (multi) {
      if (seed_tracks && seed_tracks.length) params.set("seed_tracks", seed_tracks.join(","));
      if (seed_isrcs && seed_isrcs.length) params.set("seed_isrcs", seed_isrcs.join(","));
      params.set("blend", blend);
    } else {
      params.set("track_id", track_id);
    }
    for (const k of ["tempo_match", "key", "harmonic", "mode", "genre", "include_subgenres",
                     "min_year", "max_year", "released_after", "released_before",
                     "explicit", "charted", "min_chart_peak"]) {
      if (filters[k] !== undefined && filters[k] !== null) params.set(k, String(filters[k]));
    }
    for (const [prefix, obj] of [["min", filters.min], ["max", filters.max]]) {
      for (const [attr, value] of Object.entries(obj || {})) {
        if (!TUNABLE_ATTRIBUTES.includes(attr)) {
          return text(JSON.stringify({
            error: `${prefix}.${attr} is not a filterable attribute — it would be ignored.`,
            supported: TUNABLE_ATTRIBUTES,
          }));
        }
        params.set(`${prefix}_${attr}`, String(value));
      }
    }
    return text(await apiGet(`/similar?${params}`));
  }
);

// ── Tool: country_chart (Slice 3) ─────────────────────────────────────────────

server.registerTool(
  "country_chart",
  {
    title: "Get Country Music Chart",
    annotations: { title: "Get Country Music Chart", readOnlyHint: true, openWorldHint: true },
    description:
      "Live national music chart for any of 45 supported countries (ISO alpha-2, " +
      "lowercase: us, gb, jp, de, fr, mx, …). Sourced from Apple Music RSS, cached " +
      "12 hours. Each entry is cross-referenced against the catalog so in_catalog=true " +
      "entries carry a full TrackStub you can feed straight into other tools.",
    inputSchema: {
      country: z.string().length(2).describe("ISO 3166-1 alpha-2 country code, lowercase"),
      type: z.enum(["most-played", "new-music"]).default("most-played").describe("Chart type"),
      limit: z.number().int().min(1).max(100).default(50).describe("Max entries (default 50)"),
    },
  },
  async ({ country, type = "most-played", limit = 50 }) => {
    const params = new URLSearchParams({ type, limit: String(limit) });
    return text(await apiGet(`/charts/${encodeURIComponent(country)}?${params}`));
  }
);

// ── Tool: build_radio_playlist (Slice 3) ──────────────────────────────────────

server.registerTool(
  "build_radio_playlist",
  {
    title: "Build Radio Playlist",
    annotations: { title: "Build Radio Playlist", readOnlyHint: true, openWorldHint: true },
    description:
      "Generate a harmonic + BPM-continuity DJ playlist from a seed track. Greedy walk " +
      "over the similarity index that respects Camelot wheel adjacency and BPM drift. " +
      "Returns tracks in play order — pipe straight into export_playlist for a " +
      "ready-to-mix XML/M3U file.",
    inputSchema: {
      seed_track_id: z.string().min(1).max(80).describe("Seed track id"),
      n: z.number().int().min(2).max(50).default(20).describe("Total playlist length including seed"),
      max_key_distance: z.number().int().min(0).max(12).default(2).describe("Max Camelot wheel hops between consecutive tracks"),
      bpm_drift: z.number().min(0.5).max(30).default(8).describe("Max BPM difference between consecutive tracks"),
      exclude_same_artist: z.boolean().default(false).describe("Drop seed-artist tracks"),
    },
  },
  async ({ seed_track_id, n = 20, max_key_distance = 2, bpm_drift = 8, exclude_same_artist = false }) => {
    const params = new URLSearchParams({
      seed_track_id,
      n: String(n),
      max_key_distance: String(max_key_distance),
      bpm_drift: String(bpm_drift),
      exclude_same_artist: String(exclude_same_artist),
    });
    return text(await apiGet(`/radio?${params}`));
  }
);

// ── Tool: export_playlist (Slice 3) ───────────────────────────────────────────

server.registerTool(
  "export_playlist",
  {
    title: "Export Playlist (Rekordbox / M3U / Cuesheet)",
    annotations: { title: "Export Playlist (Rekordbox / M3U / Cuesheet)", readOnlyHint: true, openWorldHint: true },
    description:
      "Generate a DJ-ready playlist file from a list of catalog track ids. Format options: " +
      "rekordbox (Pioneer XML 1.0.0 with hot cues), m3u (Extended M3U8 for Serato/Traktor/" +
      "Engine DJ/VirtualDJ), or cuesheet (plain text). Up to 200 tracks per call. " +
      "Returns the file contents as text.",
    inputSchema: {
      format: z.enum(["rekordbox", "m3u", "cuesheet"]).describe("Output format"),
      track_ids: z.array(z.string()).min(1).max(200).describe("Catalog itunes_track_ids in playlist order"),
    },
  },
  async ({ format, track_ids }) => {
    const params = new URLSearchParams({ track_ids: track_ids.join(",") });
    return plain(await apiGetText(`/export/${encodeURIComponent(format)}?${params}`));
  }
);

// ── Tool: score_transition (Set Builder) ──────────────────────────────────────

server.registerTool(
  "score_transition",
  {
    title: "Score Transition",
    annotations: { title: "Score Transition", readOnlyHint: true, openWorldHint: true },
    description:
      "Score how well one catalog track mixes into another (0-100) — the pairwise DJ " +
      "transition score no raw key/BPM API gives you. Combines Camelot-wheel key " +
      "compatibility, octave-aware BPM proximity (half/double-time counts as a match), and " +
      "energy smoothness. Returns the overall score, per-component scores " +
      "(harmonic/tempo/energy), a detail block (key relation, both Camelot keys, both BPMs, " +
      "bpm_delta, bpm_octave_matched, both energies, energy_delta) and a one-line human reason. " +
      "Both ids are catalog itunes_track_ids (e.g. 'apple_ad1829eeccb70f9a') — get them from " +
      "search_tracks or any lookup_track response. Costs 1 quota unit.",
    inputSchema: {
      from_track_id: z.string().min(1).max(80).describe("The track you're mixing FROM (catalog itunes_track_id)"),
      to_track_id: z.string().min(1).max(80).describe("The candidate track you're mixing INTO (catalog itunes_track_id)"),
    },
  },
  async ({ from_track_id, to_track_id }) => {
    const params = new URLSearchParams({ from_track_id, to_track_id });
    return text(await apiGet(`/transition?${params}`));
  }
);

// ── Tool: suggest_next_track (Set Builder) ─────────────────────────────────────

server.registerTool(
  "suggest_next_track",
  {
    title: "Suggest Next Track",
    annotations: { title: "Suggest Next Track", readOnlyHint: true, openWorldHint: true },
    description:
      "Given a seed track, return the top-N catalog tracks to play NEXT, ranked by transition " +
      "score. Each suggestion carries the same transition score, per-component scores and " +
      "human reason as score_transition (e.g. '11B->11B same key, 118->117 BPM (-0.29), energy " +
      "+0.12'), plus its genre and genre_relation to the seed. GENRE-AWARE by default " +
      "(cross_genre=auto): off-genre picks that only coincidentally share the seed's key/BPM sink " +
      "to the bottom, so a country or latin track can't top the list after a house record — use " +
      "cross_genre=strict for same-genre-family only, or allow for the old harmonic-only ranking. " +
      "The seed's sonic neighbours re-ranked for a clean mix — pair with build_setlist " +
      "to order a whole crate. seed_track_id is a catalog itunes_track_id from search_tracks or " +
      "any lookup_track response. Costs 3 quota units.",
    inputSchema: {
      seed_track_id: z.string().min(1).max(80).describe("The track currently playing (catalog itunes_track_id)"),
      n: z.number().int().min(1).max(50).default(10).describe("How many next-track suggestions to return (default 10)"),
      min_score: z.number().int().min(0).max(100).default(0).describe("Drop candidates below this overall transition score (default 0)"),
      exclude_same_artist: z.boolean().default(false).describe("Drop tracks by the seed's artist (default false)"),
      bpm_drift: z.number().min(0.5).max(30).default(12).describe("Max BPM difference pre-filter before scoring (default 12)"),
      max_key_distance: z.number().int().min(0).max(12).default(2).describe("Max Camelot-wheel hops pre-filter before scoring (default 2)"),
      cross_genre: z.enum(["auto", "allow", "strict"]).default("auto").describe("Genre handling: 'auto' (default) keeps picks in a mixable genre lane so an off-genre track that only shares key/BPM sinks to the bottom; 'strict' = same genre-family only; 'allow' = genre-blind (harmonic+tempo+energy only)"),
    },
  },
  async ({ seed_track_id, n = 10, min_score = 0, exclude_same_artist = false, bpm_drift = 12, max_key_distance = 2, cross_genre = "auto" }) => {
    const params = new URLSearchParams({
      seed_track_id,
      n: String(n),
      min_score: String(min_score),
      exclude_same_artist: String(exclude_same_artist),
      bpm_drift: String(bpm_drift),
      max_key_distance: String(max_key_distance),
      cross_genre,
    });
    return text(await apiGet(`/next-track?${params}`));
  }
);

// ── Tool: build_setlist (Set Builder) ──────────────────────────────────────────

server.registerTool(
  "build_setlist",
  {
    title: "Build Setlist",
    annotations: { title: "Build Setlist", readOnlyHint: true, openWorldHint: true },
    description:
      "Order a crate of 2-100 catalog tracks into a beat-matched DJ set that follows an energy " +
      "arc, keeping each consecutive transition harmonically and tempo-smooth. arc is one of " +
      "peak_time (default — builds to a peak then eases), warmup, cooldown, or flat. Returns " +
      "the tracks in play order, the per-step transition scores + reasons, an overall flow_score " +
      "(0-100), and any ids not found in the catalog or not yet analysed (omitted). Pipe tracks[].itunes_track_id " +
      "straight into export_playlist for a ready-to-mix Rekordbox/Serato file. track_ids are " +
      "catalog itunes_track_ids. Costs 5 quota units.",
    inputSchema: {
      track_ids: z.array(z.string().min(1).max(80)).min(2).max(100).describe("The crate to order — 2 to 100 catalog itunes_track_ids"),
      arc: z.enum(["peak_time", "warmup", "cooldown", "flat"]).default("peak_time").describe("Energy arc to follow (default peak_time)"),
      start_track_id: z.string().min(1).max(80).optional().describe("Optional fixed opener — must be one of track_ids"),
    },
  },
  async ({ track_ids, arc = "peak_time", start_track_id }) => {
    const body = { track_ids, arc };
    if (start_track_id) body.start_track_id = start_track_id;
    return text(await apiPost("/setlist", body));
  }
);

// ── Tool: get_recommendations (Recommendations — Spotify /recommendations) ─────
server.registerTool(
  "get_recommendations",
  {
    title: "Get Recommendations",
    annotations: { title: "Get Recommendations", readOnlyHint: true, openWorldHint: true },
    description:
      "Recommended tracks for one or more seed tracks — the drop-in for Spotify's removed " +
      "GET /v1/recommendations. Takes up to 5 catalog seed tracks and returns catalogue tracks " +
      "that sound like the set as a whole — ranked on the same similarity as find_similar_tracks " +
      "(mainly a PANNs audio embedding, blended with audio features), RE-RANKED by genre affinity " +
      "(so a close-sounding cross-genre track doesn't outrank same-genre picks). Returns `seeds` " +
      "(each {id, found}), `count`, and `tracks` (each {track, score, genre_relation}; track " +
      "carries its genre). `genre_relation` is 'same', 'compatible' (different but mixable " +
      "family), 'cross' (unrelated), or 'unknown' (either side has no mapped genre), measured " +
      "against the PRIMARY seed — the first of your seed_tracks we could actually use, so " +
      "reordering seed_tracks changes it and a skipped seed never becomes the reference. " +
      "With a SINGLE seed the field is the ranking's own verdict, so it explains the order — the " +
      "same contract as find_similar_tracks and suggest_next_track. With SEVERAL seeds the " +
      "ranking considers ALL of them while the label stays relative to your primary seed, so a " +
      "'cross' label on a multi-seed call does NOT mean the track was pushed down — it may share " +
      "a family with another of your seeds. " +
      "`score` is the similarity to the seed set (the same blended similarity find_similar_tracks " +
      "returns); genre affinity and target preferences influence ORDER, not the score, so the list " +
      "is NOT strictly score-descending. Use cross_genre=strict " +
      "to return same-genre-family tracks ONLY (off-genre dropped server-side), or allow to " +
      "disable the genre ranking. seed_tracks are catalog itunes_track_ids " +
      "(e.g. 'apple_ad1829eeccb70f9a') from search_tracks or any lookup_track response. " +
      "NO id? Pass `track` (+ optional `artist`) instead and we resolve the name to the best catalog " +
      "match and seed on it — the resolved track is echoed back as `seed_query`; seed_tracks wins if " +
      "both are given. " +
      "TUNING: `min`/`max` are HARD filters and `target` is a preference (nearer ranks higher, " +
      "nothing removed) over these attributes — acousticness, danceability, duration_ms, energy, " +
      "loudness, tempo, valence. " +
      "NOTE: `popularity` (2026-08-27), `liveness`, `speechiness` (2026-09-26) and " +
      "`instrumentalness` (2026-09-27) are RETIRED as tunables and return a 400 — popularity " +
      "recorded how a track entered our catalogue, not audience size; the other three are " +
      "returned as null for catalogue tracks. " +
      "energy/danceability/valence are on FreqBlog's own scale (not Spotify's) — derive thresholds " +
      "from our values rather than reusing Spotify-tuned ones. " +
      "e.g. min={tempo:100}, max={tempo:130}, target={energy:0.8} for energetic 100-130 BPM tracks. " +
      "When you tune, the response adds a `filters` block saying what applied, how many tracks each " +
      "bound removed (`dropped_by`) and whether the bounds ran out of catalogue before `limit` " +
      "(`limit_reached`) — if the list is short, read that BEFORE assuming the catalogue is thin. " +
      "Costs 2 quota units.",
    inputSchema: {
      seed_tracks: z
        .array(z.string().min(1).max(80))
        .min(1)
        .max(5)
        .optional()
        .describe("1-5 catalog itunes_track_ids to base recommendations on (blended into a feature-space centroid). Omit and use `track`(+`artist`) to seed by name instead"),
      track: z.string().min(1).max(200).optional().describe("Seed by track NAME instead of an id — resolved to the best catalog match (echoed back as seed_query). Pair with `artist` to disambiguate. Ignored when seed_tracks is given"),
      artist: z.string().min(1).max(200).optional().describe("Artist name narrowing the `track` seed (case-insensitive)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Number of recommendations to return (default 20)"),
      exclude_seed_artists: z.boolean().default(false).describe("Drop tracks by any of the seed artists (default false)"),
      cross_genre: z.enum(["auto", "allow", "strict"]).default("auto").describe("Genre handling (mirrors suggest_next_track): 'auto' (default) re-ranks by genre affinity so a feature-close cross-genre track can't outrank same-genre picks; 'strict' = same genre-family only (off-genre dropped server-side); 'allow' = genre-blind (pure audio-feature cosine)"),
      min: z.record(z.string(), z.number()).optional().describe(`HARD lower bounds, e.g. {tempo:100, energy:0.5}. Tracks below the bound — and tracks we hold no analysed value for — are dropped. Attributes: ${TUNABLE_ATTRIBUTES.join(", ")}`),
      max: z.record(z.string(), z.number()).optional().describe(`HARD upper bounds, e.g. {tempo:130}. Same attributes as \`min\`. Combine the two for a range`),
      target: z.record(z.string(), z.number()).optional().describe(`PREFERRED values, e.g. {energy:0.8}. Tracks nearer the value rank higher; unlike min/max nothing is removed. Same attributes as \`min\``),
    },
  },
  async ({ seed_tracks, track, artist, limit = 20, exclude_seed_artists = false, cross_genre = "auto", min, max, target }) => {
    const params = new URLSearchParams({
      limit: String(limit),
      exclude_seed_artists: String(exclude_seed_artists),
      cross_genre,
    });
    if (seed_tracks && seed_tracks.length) {
      params.set("seed_tracks", seed_tracks.join(","));
    } else if (track) {
      params.set("track", track);
      if (artist) params.set("artist", artist);
    } else {
      return text('{"error":"Provide either seed_tracks (1-5 catalog itunes_track_ids) or a track name (with optional artist)."}');
    }
    // Reject an unknown attribute HERE, not at the API. A client-side guard is what an
    // MCP caller actually hits, and a tunable that silently vanishes is the exact bug
    // this feature exists to kill (2026-08-17) — the model would report a filtered list
    // that was never filtered.
    for (const [prefix, obj] of [["min", min], ["max", max], ["target", target]]) {
      for (const [attr, value] of Object.entries(obj || {})) {
        if (!TUNABLE_ATTRIBUTES.includes(attr)) {
          return text(JSON.stringify({
            error: `${prefix}.${attr} is not a tunable attribute — it would be ignored, so nothing was filtered.`,
            supported: TUNABLE_ATTRIBUTES,
          }));
        }
        params.set(`${prefix}_${attr}`, String(value));
      }
    }
    return text(await apiGet(`/recommendations?${params}`));
  }
);

// ── Tool: get_related_artists (Recommendations — Spotify related-artists) ─────
server.registerTool(
  "get_related_artists",
  {
    title: "Get Related Artists",
    annotations: { title: "Get Related Artists", readOnlyHint: true, openWorldHint: true },
    description:
      "Artists related to a seed artist — the drop-in for Spotify's removed " +
      "GET /v1/artists/{id}/related-artists. No artist graph exists, so we derive one: build the " +
      "seed artist's track-vector centroid, take its nearest catalogue tracks, aggregate by artist " +
      "(each scored on its top-3 track similarities so a prolific artist can't dominate) plus a " +
      "same-genre lift and a cross-genre penalty. Returns `artist`, `count`, and `related` (each " +
      "{artist_name, score, match_count, sample_track_id}). Pass a sample_track_id straight to " +
      "lookup_track or suggest_next_track. Costs 2 quota units.",
    inputSchema: {
      artist: z.string().min(1).max(200).describe("Seed artist name (as it appears in the catalog; case-insensitive)"),
      limit: z.number().int().min(1).max(50).default(20).describe("Number of related artists to return (default 20)"),
    },
  },
  async ({ artist, limit = 20 }) => {
    const params = new URLSearchParams({ artist, limit: String(limit) });
    return text(await apiGet(`/related-artists?${params}`));
  }
);

// ── Tool: track_artwork_url (Slice 7) ─────────────────────────────────────────

server.registerTool(
  "track_artwork_url",
  {
    title: "Get Track Artwork URL",
    annotations: { title: "Get Track Artwork URL", readOnlyHint: true, openWorldHint: true },
    description:
      "Get a cover-art image URL for a track. Resolves catalogue artwork for numeric " +
      "catalog ids, or Cover Art Archive via MBID for the rest. Returns the final " +
      "image URL string (the API endpoint 302-redirects; this tool returns the redirect target). " +
      "Costs 1 quota unit; a track with no cover art (404) is free.",
    inputSchema: {
      track_id: z.string().min(1).max(80).describe("Catalog itunes_track_id"),
      size: z.number().int().min(100).max(1200).default(600).describe("Desired image size in pixels"),
    },
  },
  async ({ track_id, size = 600 }) => {
    const params = new URLSearchParams({ size: String(size) });
    return plain(await apiGetRedirect(`/track/${encodeURIComponent(track_id)}/artwork?${params}`));
  }
);

// ── Tool: track_lyrics (Slice 8) ──────────────────────────────────────────────

server.registerTool(
  "track_lyrics",
  {
    title: "Check Track Lyrics Availability",
    annotations: { title: "Check Track Lyrics Availability", readOnlyHint: true, openWorldHint: true },
    description:
      "Whether the open LRClib dataset has lyrics for a catalog track (has_plain_lyrics, " +
      "has_synced_lyrics, instrumental) plus a lyrics_url to fetch them from LRClib directly. " +
      "Lyric TEXT is not returned (lyrics are publisher-owned; plain_lyrics is always null). " +
      "Free — not counted against your quota.",
    inputSchema: {
      track_id: z.string().min(1).max(80).describe("Catalog itunes_track_id"),
    },
  },
  async ({ track_id }) => {
    return text(await apiGet(`/track/${encodeURIComponent(track_id)}/lyrics`));
  }
);

// ── Tool: track_waveform_svg (Slice 8) ────────────────────────────────────────

server.registerTool(
  "track_waveform_svg",
  {
    title: "Render Track Waveform (SVG)",
    annotations: { title: "Render Track Waveform (SVG)", readOnlyHint: true, openWorldHint: true },
    description:
      "SVG waveform render of the track's 30-second commercial preview. 120 RMS-bucketed " +
      "bars themable via CSS currentColor. Returns the SVG markup as text — embed " +
      "directly in HTML or save to a .svg file. Catalog tracks with numeric catalog ids " +
      "only; synthetic ids (mb:) return 404. Costs 1 quota unit.",
    inputSchema: {
      track_id: z.string().min(1).max(80).describe("Numeric catalog itunes_track_id"),
      w: z.number().int().min(120).max(2400).default(600).describe("Width in px"),
      h: z.number().int().min(20).max(400).default(80).describe("Height in px"),
    },
  },
  async ({ track_id, w = 600, h = 80 }) => {
    const params = new URLSearchParams({ w: String(w), h: String(h) });
    return plain(await apiGetText(`/track/${encodeURIComponent(track_id)}/waveform.svg?${params}`));
  }
);
// ── Tool: tag_track (Tags) ──────────────────────────────────────────────────

server.registerTool(
  "tag_track",
  {
    title: "Tag Track",
    annotations: { title: "Tag Track", readOnlyHint: true, openWorldHint: true },
    description:
      "Get a compact, HONESTLY-LABELLED tag list for a track — energy / danceability / valence / " +
      "acousticness / instrumentalness (instrumental vs vocal, judged on the 30-second preview), " +
      "plus a mood tag and a broad genre tag. It is a tag-shaped " +
      "projection of the same open-data analysis lookup_track returns (no audio upload, no extra " +
      "compute), so it costs the same 1 quota unit and is charged only on a served result. The " +
      "differentiator vs opaque taggers (e.g. Cyanite) is that EVERY tag carries its own " +
      "`confidence` (measured = a numeric audio feature, source in `provenance` | derived = MIREX mood from valence+energy | " +
      "model-estimated = AcousticBrainz mood SVM probability, raw prob in `value` | catalog-genre = " +
      "broad catalogue tag) and `provenance` (librosa | panns | valence+energy | acousticbrainz | catalog). " +
      "`value` is the [0,1] score for numeric tags and null for label-only tags (mood category, " +
      "genre). Provide AT LEAST ONE of: a track name (optionally with artist), an ISRC, a " +
      "MusicBrainz recording ID (mbid), a Spotify track ID, or a catalog track_id " +
      "(itunes_track_id from any prior response); sending several is fine — they resolve by " +
      "precedence (track > isrc > track_id > mbid > spotify_id). The broad, reliable coverage is the MEASURED tags " +
      "from our own analysis (librosa signal analysis + a PANNs-based model) over the analysed " +
      "catalogue (plus on-demand by name); MBID/ISRC additionally reach 7.5M+ AcousticBrainz recordings WHEN you supply that " +
      "identifier. For the full numeric feature set use lookup_track; for nearest tracks use " +
      "find_similar_tracks. Returns { track, count, tags, disclaimer }.",
    inputSchema: {
      track: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Track name. Supply this OR isrc OR mbid OR spotify_id OR track_id."),
      artist: z
        .string()
        .max(200)
        .optional()
        .describe("Artist name — only used alongside `track`; improves accuracy."),
      isrc: z
        .string()
        .max(15)
        .optional()
        .describe("ISRC, e.g. USUM71900001."),
      mbid: z
        .string()
        .max(40)
        .optional()
        .describe("MusicBrainz recording ID (UUID). Tags come from AcousticBrainz for that exact recording."),
      spotify_id: z
        .string()
        .max(80)
        .optional()
        .describe("Spotify track ID. No longer resolved (since 2026-12-10, Spotify's developer terms) — always misses. Use track (+artist) or isrc."),
      track_id: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("Catalog itunes_track_id from any prior response (e.g. search_tracks or a lookup_track result)."),
    },
  },
  async ({ track, artist, isrc, mbid, spotify_id, track_id }) => {
    const supplied = [
      // /tag's precedence — the same as /lookup's since 2026-12-14, when /lookup gained
      // track_id in the same slot. Mirrors music-api app/lookup_params.TAG_MODE_PRECEDENCE
      // (== LOOKUP_MODE_PRECEDENCE); keep the three in step.
      ["track", track],
      ["isrc", isrc],
      ["track_id", track_id],
      ["mbid", mbid],
      ["spotify_id", spotify_id],
    ].filter(([, v]) => v != null && String(v).length > 0);
    if (supplied.length === 0) {
      throw new Error(
        "Provide at least one of: track (optionally with artist), isrc, mbid, spotify_id, or track_id."
      );
    }
    const [k, value] = supplied[0];
    const params = new URLSearchParams({ [k]: String(value) });
    if (k === "track" && artist) params.set("artist", artist);
    return text(await apiGet(`/tag?${params}`));
  }
);

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[music-metadata-mcp] Server running on stdio (v${PKG_VERSION} — 25 tools)\n`);
