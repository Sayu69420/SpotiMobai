import {
  AUDIOPHILE_EQ_PRESETS,
  AUDIO_FILTER_PRESETS,
  BUILTIN_EQ_PRESET_NAMES,
  DEFAULT_VOLUME,
  EQ_BAND_COUNT,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  MAX_VOLUME,
  MIN_VOLUME,
  PlaybackSessionSchema,
  SearchSourceSchema,
  createFlatEqBands,
  getEquivalentTrackIds,
  parseCanonicalTrackId,
  resolveEqPresetAlias,
  type AudioFilterPreset,
  type CacheMaxSizeGb,
  type DailyMix,
  type EqPresetRecord,
  type EqualizerBand,
  type FavoriteEntry,
  type HistoryEntry,
  type ListeningCommitRequest,
  type ListeningStats,
  type LoudnessMode,
  type PlaybackSession,
  type Playlist,
  type PlaylistSummary,
  type PlaylistTrack,
  type RequesterOrigin,
  type SearchSource,
  type TopArtistStat,
  type TopTrackStat,
  type Track,
} from '@kaijin-re-zero/shared';
import { storeGetJson, storeSetJson, storeRemove } from './storage';

// --- Errors ---

export class EngineError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'EngineError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, code = 'BAD_REQUEST') => new EngineError(400, code, message);
export const notFound = (message: string, code = 'NOT_FOUND') => new EngineError(404, code, message);
export const conflict = (message: string, code = 'CONFLICT') => new EngineError(409, code, message);
export const forbidden = (message: string, code = 'FORBIDDEN') => new EngineError(403, code, message);

function uuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function normalizeSource(raw: string): SearchSource {
  const parsed = SearchSourceSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'url';
}

function normalizeOrigin(raw: string | null | undefined): RequesterOrigin {
  if (raw === 're-zero' || raw === 'autoplay' || raw === 'app') return raw;
  return 'app';
}

// --- History ---

interface HistoryRow {
  id: number;
  trackIdentifier: string;
  trackEncoded: string;
  title: string;
  author: string;
  durationMs: number;
  uri: string | null;
  artworkUrl: string | null;
  source: string;
  localPath: string | null;
  requesterId: string | null;
  requesterName: string | null;
  requesterOrigin: string;
  listenedMs: number;
  countedPlay: number;
  playSessionId: string | null;
  playedAt: string;
}

const HISTORY_KEY = 'history';
const MAX_HISTORY_ROWS = 5000;

export class HistoryRepository {
  private rows: HistoryRow[];
  private nextId: number;

  constructor() {
    const stored = storeGetJson<{ nextId: number; rows: HistoryRow[] }>(HISTORY_KEY, {
      nextId: 1,
      rows: [],
    });
    this.rows = Array.isArray(stored.rows) ? stored.rows : [];
    this.nextId =
      typeof stored.nextId === 'number' && stored.nextId > 0
        ? stored.nextId
        : this.rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  }

  private persist(): void {
    if (this.rows.length > MAX_HISTORY_ROWS) {
      this.rows = this.rows.slice(this.rows.length - MAX_HISTORY_ROWS);
    }
    storeSetJson(HISTORY_KEY, { nextId: this.nextId, rows: this.rows });
  }

  private mapRow(row: HistoryRow, playCount?: number): HistoryEntry {
    return {
      historyId: row.id,
      encoded: row.trackEncoded,
      identifier: row.trackIdentifier,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      isStream: row.durationMs === 0,
      isSeekable: row.durationMs > 0,
      uri: row.uri,
      artworkUrl: row.artworkUrl,
      source: normalizeSource(row.source),
      localPath: row.localPath,
      requester: row.requesterName
        ? {
            id: row.requesterId ?? 'unknown',
            username: row.requesterName,
            displayName: row.requesterName,
            avatarUrl: null,
            origin: normalizeOrigin(row.requesterOrigin),
          }
        : null,
      playedAt: row.playedAt,
      ...(playCount !== undefined ? { playCount } : {}),
    };
  }

  recordPlay(_guildId: string | null, track: Track): number {
    const now = new Date().toISOString();
    const id = this.nextId++;
    this.rows.push({
      id,
      trackIdentifier: track.identifier,
      trackEncoded: track.encoded,
      title: track.title,
      author: track.author,
      durationMs: Math.max(0, Math.round(track.durationMs || 0)),
      uri: track.uri ?? null,
      artworkUrl: track.artworkUrl ?? null,
      source: track.source,
      localPath: track.localPath ?? null,
      requesterId: track.requester?.id ?? null,
      requesterName: track.requester?.displayName ?? track.requester?.username ?? null,
      requesterOrigin: track.requester?.origin ?? 'app',
      listenedMs: 0,
      countedPlay: 0,
      playSessionId: null,
      playedAt: now,
    });
    this.persist();
    return id;
  }

  commitListeningSession(payload: ListeningCommitRequest): number {
    const now = new Date().toISOString();
    const track = payload.track;
    const totalListenedMs = Math.max(0, Math.round(payload.totalListenedMs));
    const countedPlay = payload.countedPlay ? 1 : 0;

    const existing = this.rows.find((r) => r.playSessionId === payload.playSessionId);
    if (existing) {
      existing.listenedMs = Math.max(existing.listenedMs, totalListenedMs);
      existing.countedPlay = Math.max(existing.countedPlay, countedPlay);
      existing.playedAt = now;
      this.persist();
      return existing.id;
    }

    const id = this.nextId++;
    this.rows.push({
      id,
      trackIdentifier: track.identifier,
      trackEncoded: track.encoded,
      title: track.title,
      author: track.author,
      durationMs: Math.max(0, Math.round(track.durationMs || 0)),
      uri: track.uri ?? null,
      artworkUrl: track.artworkUrl ?? null,
      source: track.source,
      localPath: track.localPath ?? null,
      requesterId: track.requester?.id ?? 're-zero-local',
      requesterName: track.requester?.displayName ?? track.requester?.username ?? 'SpotiMobai',
      requesterOrigin: track.requester?.origin ?? 're-zero',
      listenedMs: totalListenedMs,
      countedPlay,
      playSessionId: payload.playSessionId,
      playedAt: now,
    });
    this.persist();
    return id;
  }

  listRecent(options: { limit?: number; unique?: boolean } = {}): HistoryEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 30));
    const unique = options.unique ?? true;

    if (!unique) {
      return [...this.rows]
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map((r) => this.mapRow(r));
    }

    const groups = new Map<string, { latest: HistoryRow; count: number }>();
    for (const row of this.rows) {
      const g = groups.get(row.trackIdentifier);
      if (!g) {
        groups.set(row.trackIdentifier, { latest: row, count: 1 });
      } else {
        g.count += 1;
        if (row.id > g.latest.id) g.latest = row;
      }
    }
    return Array.from(groups.values())
      .sort((a, b) => b.latest.id - a.latest.id)
      .slice(0, limit)
      .map((g) => this.mapRow(g.latest, g.count));
  }

  getRecentIdentifiers(limit = 30): Set<string> {
    return new Set(
      [...this.rows]
        .sort((a, b) => b.id - a.id)
        .slice(0, Math.max(0, limit))
        .map((r) => r.trackIdentifier),
    );
  }

  getLastPlayedMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const row of this.rows) {
      const ts = Date.parse(row.playedAt);
      if (!Number.isFinite(ts)) continue;
      for (const variant of getEquivalentTrackIds(row.trackIdentifier)) {
        const prev = map.get(variant) ?? 0;
        if (ts > prev) map.set(variant, ts);
      }
    }
    return map;
  }

  /** Raw counted_play rows for artist userPlays aggregation (GROUP BY track_identifier). */
  getCountedPlayCountsByIdentifier(): Array<{ trackIdentifier: string; plays: number }> {
    const counts = new Map<string, number>();
    for (const row of this.rows) {
      if (row.countedPlay !== 1) continue;
      counts.set(row.trackIdentifier, (counts.get(row.trackIdentifier) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([trackIdentifier, plays]) => ({ trackIdentifier, plays }));
  }

  getStats(topLimit: number, favoritesCount: number, playlistsCount: number): ListeningStats {
    const clampedTop = Math.max(1, Math.min(50, topLimit));
    const canonicalKey = (id: string) =>
      id.length === 11 && !id.includes(':') ? `yt:${id}` : id;

    let totalPlays = 0;
    let totalDurationMs = 0;
    const uniqueTrackSet = new Set<string>();
    const trackGroups = new Map<
      string,
      { latestRow: HistoryRow; playCount: number; lastPlayedAt: string }
    >();
    const artistCounts = new Map<string, { author: string; playCount: number }>();

    for (const row of this.rows) {
      totalDurationMs += Math.max(0, row.listenedMs || 0);
      if (row.countedPlay !== 1) continue;
      totalPlays += 1;
      const key = canonicalKey(row.trackIdentifier);
      uniqueTrackSet.add(key);
      const g = trackGroups.get(key);
      if (!g) {
        trackGroups.set(key, { latestRow: row, playCount: 1, lastPlayedAt: row.playedAt });
      } else {
        g.playCount += 1;
        if (row.id > g.latestRow.id) g.latestRow = row;
        if (row.playedAt > g.lastPlayedAt) g.lastPlayedAt = row.playedAt;
      }
      if (row.author.trim() !== '') {
        const aKey = row.author.trim().toLowerCase();
        const ag = artistCounts.get(aKey);
        if (!ag) {
          artistCounts.set(aKey, { author: row.author, playCount: 1 });
        } else {
          ag.playCount += 1;
        }
      }
    }

    const topTracks: TopTrackStat[] = Array.from(trackGroups.values())
      .sort((a, b) => b.playCount - a.playCount || b.latestRow.id - a.latestRow.id)
      .slice(0, clampedTop)
      .map((g) => ({
        track: {
          encoded: g.latestRow.trackEncoded,
          identifier: g.latestRow.trackIdentifier,
          title: g.latestRow.title,
          author: g.latestRow.author,
          durationMs: g.latestRow.durationMs,
          isStream: g.latestRow.durationMs === 0,
          isSeekable: g.latestRow.durationMs > 0,
          uri: g.latestRow.uri,
          artworkUrl: g.latestRow.artworkUrl,
          source: normalizeSource(g.latestRow.source),
          localPath: g.latestRow.localPath,
        },
        playCount: g.playCount,
        lastPlayedAt: g.lastPlayedAt,
      }));

    const topArtists: TopArtistStat[] = Array.from(artistCounts.values())
      .sort((a, b) => b.playCount - a.playCount || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0))
      .slice(0, clampedTop)
      .map((a) => ({ author: a.author, playCount: a.playCount }));

    return {
      totalPlays,
      totalDurationMs,
      uniqueTracks: uniqueTrackSet.size,
      favoritesCount,
      playlistsCount,
      topTracks,
      topArtists,
    };
  }

  clearAll(): number {
    const count = this.rows.length;
    this.rows = [];
    this.persist();
    return count;
  }
}

// --- Favorites ---

interface FavoriteRow {
  trackIdentifier: string;
  trackEncoded: string;
  title: string;
  author: string;
  durationMs: number;
  uri: string | null;
  artworkUrl: string | null;
  source: string;
  localPath: string | null;
  isStream?: boolean;
  isSeekable?: boolean;
  favoritedAt: string;
}

const FAVORITES_KEY = 'favorites';

export class FavoritesRepository {
  private rows: FavoriteRow[];

  constructor() {
    const stored = storeGetJson<FavoriteRow[]>(FAVORITES_KEY, []);
    this.rows = Array.isArray(stored) ? stored : [];
  }

  private persist(): void {
    storeSetJson(FAVORITES_KEY, this.rows);
  }

  list(): FavoriteEntry[] {
    return [...this.rows]
      .sort((a, b) => (a.favoritedAt < b.favoritedAt ? 1 : a.favoritedAt > b.favoritedAt ? -1 : 0))
      .map((row) => ({
        encoded: row.trackEncoded,
        identifier: row.trackIdentifier,
        title: row.title,
        author: row.author,
        durationMs: row.durationMs,
        isStream: row.durationMs === 0,
        isSeekable: row.durationMs > 0,
        uri: row.uri,
        artworkUrl: row.artworkUrl,
        source: normalizeSource(row.source),
        localPath: row.localPath,
        favoritedAt: row.favoritedAt,
      }));
  }

  isFavorited(trackIdentifier: string): boolean {
    const variants = getEquivalentTrackIds(trackIdentifier);
    return this.rows.some((r) => variants.includes(r.trackIdentifier));
  }

  getIdentifierSet(): Set<string> {
    const out = new Set<string>();
    for (const r of this.rows) {
      out.add(r.trackIdentifier);
      const parsed = parseCanonicalTrackId(r.trackIdentifier);
      if (parsed.canonicalId) out.add(parsed.canonicalId);
      if (parsed.prefix === 'yt' && parsed.rawId) out.add(parsed.rawId);
    }
    return out;
  }

  toggle(track: Track): { isFavorited: boolean; item?: FavoriteEntry } {
    const variants = getEquivalentTrackIds(track.identifier);
    const existingIndex = this.rows.findIndex((r) => variants.includes(r.trackIdentifier));
    if (existingIndex >= 0) {
      this.rows = this.rows.filter((r) => !variants.includes(r.trackIdentifier));
      this.persist();
      return { isFavorited: false };
    }
    const now = new Date().toISOString();
    const durationMs = Math.max(0, Math.round(track.durationMs || 0));
    const row: FavoriteRow = {
      trackIdentifier: track.identifier,
      trackEncoded: track.encoded,
      title: track.title,
      author: track.author,
      durationMs,
      uri: track.uri ?? null,
      artworkUrl: track.artworkUrl ?? null,
      source: track.source,
      localPath: track.localPath ?? null,
      favoritedAt: now,
    };
    this.rows.push(row);
    this.persist();
    return {
      isFavorited: true,
      item: {
        encoded: track.encoded,
        identifier: track.identifier,
        title: track.title,
        author: track.author,
        durationMs,
        isStream: track.isStream,
        isSeekable: track.isSeekable,
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        favoritedAt: now,
      },
    };
  }

  count(): number {
    return this.rows.length;
  }
}

// --- Playlists ---

interface PlaylistRow {
  id: string;
  name: string;
  description: string | null;
  coverUrl: string | null;
  sourceUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PlaylistTrackRow {
  id: string;
  playlistId: string;
  position: number;
  trackIdentifier: string;
  trackEncoded: string;
  title: string;
  author: string;
  durationMs: number;
  uri: string | null;
  artworkUrl: string | null;
  source: string;
  localPath: string | null;
  addedAt: string;
}

const PLAYLISTS_KEY = 'playlists';
const PLAYLIST_TRACKS_KEY = 'playlistTracks';

export class PlaylistsRepository {
  private playlists: PlaylistRow[];
  private tracks: PlaylistTrackRow[];

  constructor() {
    const storedP = storeGetJson<PlaylistRow[]>(PLAYLISTS_KEY, []);
    const storedT = storeGetJson<PlaylistTrackRow[]>(PLAYLIST_TRACKS_KEY, []);
    this.playlists = Array.isArray(storedP) ? storedP : [];
    this.tracks = Array.isArray(storedT) ? storedT : [];
  }

  private persist(): void {
    storeSetJson(PLAYLISTS_KEY, this.playlists);
    storeSetJson(PLAYLIST_TRACKS_KEY, this.tracks);
  }

  private mapSummary(p: PlaylistRow): PlaylistSummary {
    const tracks = this.tracks.filter((t) => t.playlistId === p.id);
    const totalDurationMs = tracks.reduce((s, t) => s + (t.durationMs || 0), 0);
    const sorted = tracks.sort((a, b) => a.position - b.position);
    const firstArtwork = sorted.find((t) => t.artworkUrl)?.artworkUrl ?? null;
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      coverUrl: p.coverUrl ?? firstArtwork,
      trackCount: tracks.length,
      totalDurationMs,
      sourceUrl: p.sourceUrl,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  listSummaries(): PlaylistSummary[] {
    return [...this.playlists]
      .sort((a, b) =>
        a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.createdAt < b.createdAt ? 1 : -1,
      )
      .map((p) => this.mapSummary(p));
  }

  getSummaryById(id: string): PlaylistSummary | null {
    const p = this.playlists.find((x) => x.id === id);
    return p ? this.mapSummary(p) : null;
  }

  getById(id: string): Playlist | null {
    const p = this.playlists.find((x) => x.id === id);
    if (!p) return null;
    const summary = this.mapSummary(p);
    const tracks: PlaylistTrack[] = this.tracks
      .filter((t) => t.playlistId === id)
      .sort((a, b) => a.position - b.position)
      .map((row) => ({
        entryId: row.id,
        position: row.position,
        addedAt: row.addedAt,
        encoded: row.trackEncoded,
        identifier: row.trackIdentifier,
        title: row.title,
        author: row.author,
        durationMs: row.durationMs,
        isStream: row.durationMs === 0,
        isSeekable: row.durationMs > 0,
        uri: row.uri,
        artworkUrl: row.artworkUrl,
        source: normalizeSource(row.source),
        localPath: row.localPath,
      }));
    return { ...summary, tracks };
  }

  getByName(name: string): Playlist | null {
    const lower = name.trim().toLowerCase();
    const row = this.playlists.find((p) => p.name.toLowerCase() === lower);
    return row ? this.getById(row.id) : null;
  }

  create(input: {
    name: string;
    description?: string | null;
    coverUrl?: string | null;
    sourceUrl?: string | null;
  }): Playlist {
    const cleanName = input.name.trim();
    if (!cleanName) throw badRequest('Playlist name cannot be empty', 'INVALID_PLAYLIST_NAME');
    if (this.playlists.some((p) => p.name.toLowerCase() === cleanName.toLowerCase())) {
      throw conflict(`A playlist named "${cleanName}" already exists`, 'PLAYLIST_NAME_EXISTS');
    }
    const id = uuid();
    const now = new Date().toISOString();
    const row: PlaylistRow = {
      id,
      name: cleanName,
      description: input.description ?? null,
      coverUrl: input.coverUrl ?? null,
      sourceUrl: input.sourceUrl ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.playlists.push(row);
    this.persist();
    return {
      id,
      name: cleanName,
      description: row.description,
      coverUrl: row.coverUrl,
      trackCount: 0,
      totalDurationMs: 0,
      sourceUrl: row.sourceUrl,
      createdAt: now,
      updatedAt: now,
      tracks: [],
    };
  }

  update(
    id: string,
    patch: { name?: string; description?: string | null; coverUrl?: string | null },
  ): PlaylistSummary | null {
    const current = this.playlists.find((p) => p.id === id);
    if (!current) return null;
    const currentSummary = this.mapSummary(current);
    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!nextName) throw badRequest('Playlist name cannot be empty', 'INVALID_PLAYLIST_NAME');
    if (patch.name !== undefined && nextName.toLowerCase() !== current.name.toLowerCase()) {
      if (this.playlists.some((p) => p.id !== id && p.name.toLowerCase() === nextName.toLowerCase())) {
        throw conflict(`A playlist named "${nextName}" already exists`, 'PLAYLIST_NAME_EXISTS');
      }
    }
    current.name = nextName;
    if (patch.description !== undefined) current.description = patch.description;
    if (patch.coverUrl !== undefined) current.coverUrl = patch.coverUrl;
    current.updatedAt = new Date().toISOString();
    void currentSummary;
    this.persist();
    return this.getSummaryById(id);
  }

  delete(id: string): boolean {
    const before = this.playlists.length;
    this.playlists = this.playlists.filter((p) => p.id !== id);
    if (this.playlists.length === before) return false;
    this.tracks = this.tracks.filter((t) => t.playlistId !== id);
    this.persist();
    return true;
  }

  addTracks(playlistId: string, tracksToAdd: Track[]): Playlist | null {
    const existing = this.playlists.find((p) => p.id === playlistId);
    if (!existing) return null;
    if (tracksToAdd.length === 0) return this.getById(playlistId);

    const now = new Date().toISOString();
    const maxPos = this.tracks
      .filter((t) => t.playlistId === playlistId)
      .reduce((m, t) => Math.max(m, t.position), -1);
    let nextPos = maxPos + 1;
    let firstArt = existing.coverUrl;
    for (const track of tracksToAdd) {
      if (!firstArt && track.artworkUrl) firstArt = track.artworkUrl;
      this.tracks.push({
        id: uuid(),
        playlistId,
        position: nextPos++,
        trackIdentifier: track.identifier,
        trackEncoded: track.encoded,
        title: track.title,
        author: track.author,
        durationMs: Math.max(0, Math.round(track.durationMs || 0)),
        uri: track.uri ?? null,
        artworkUrl: track.artworkUrl ?? null,
        source: track.source,
        localPath: track.localPath ?? null,
        addedAt: now,
      });
    }
    existing.updatedAt = now;
    if (firstArt && !existing.coverUrl) existing.coverUrl = firstArt;
    this.persist();
    return this.getById(playlistId);
  }

  reorderTrack(playlistId: string, fromIndex: number, toIndex: number): Playlist | null {
    const pl = this.getById(playlistId);
    if (!pl) return null;
    const count = pl.tracks.length;
    if (count === 0) return pl;
    if (fromIndex < 0 || fromIndex >= count || toIndex < 0 || toIndex >= count) {
      throw badRequest(
        `Invalid reorder indices (${fromIndex} -> ${toIndex}) for playlist with ${count} tracks`,
        'INVALID_REORDER_INDEX',
      );
    }
    if (fromIndex === toIndex) return pl;
    const orderedIds = pl.tracks.map((t) => t.entryId);
    const [moved] = orderedIds.splice(fromIndex, 1);
    orderedIds.splice(toIndex, 0, moved);
    orderedIds.forEach((entryId, idx) => {
      const row = this.tracks.find((t) => t.id === entryId);
      if (row) row.position = idx;
    });
    const p = this.playlists.find((x) => x.id === playlistId);
    if (p) p.updatedAt = new Date().toISOString();
    this.persist();
    return this.getById(playlistId);
  }

  removeTrack(playlistId: string, entryId: string): Playlist | null {
    const pl = this.getById(playlistId);
    if (!pl) return null;
    const target = pl.tracks.find((t) => t.entryId === entryId);
    if (!target) return null;
    this.tracks = this.tracks.filter((t) => t.id !== entryId);
    this.tracks
      .filter((t) => t.playlistId === playlistId)
      .sort((a, b) => a.position - b.position)
      .forEach((row, idx) => {
        row.position = idx;
      });
    const p = this.playlists.find((x) => x.id === playlistId);
    if (p) p.updatedAt = new Date().toISOString();
    this.persist();
    return this.getById(playlistId);
  }
}

// --- EQ Presets ---

export function normalizeEqBands(bands: EqualizerBand[]): EqualizerBand[] {
  const result = createFlatEqBands();
  for (const item of bands) {
    const band = Math.round(item.band);
    if (band >= 0 && band < EQ_BAND_COUNT) {
      const clampedGain = Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, Number(item.gain) || 0));
      result[band] = { band, gain: Math.round(clampedGain * 1000) / 1000 };
    }
  }
  return result;
}

const BUILTIN_EQ_NAMES = new Set<string>(BUILTIN_EQ_PRESET_NAMES);
const EQ_CUSTOM_KEY = 'eqPresets';

interface CustomEqRow {
  name: string;
  bandsJson: string;
  updatedAt: string;
}

function getBuiltinPresets(): EqPresetRecord[] {
  return BUILTIN_EQ_PRESET_NAMES.map((name) => {
    const meta = AUDIOPHILE_EQ_PRESETS.find((p) => p.id === name);
    return {
      name,
      isBuiltin: true,
      bands: normalizeEqBands(meta ? [...meta.bands] : createFlatEqBands()),
    };
  });
}

export class EqRepository {
  private rows: CustomEqRow[];

  constructor() {
    const stored = storeGetJson<CustomEqRow[]>(EQ_CUSTOM_KEY, []);
    this.rows = Array.isArray(stored) ? stored : [];
  }

  private persist(): void {
    storeSetJson(EQ_CUSTOM_KEY, this.rows);
  }

  list(): EqPresetRecord[] {
    const builtin = getBuiltinPresets();
    const customs: EqPresetRecord[] = this.rows
      .map((row) => {
        let bands: EqualizerBand[] = createFlatEqBands();
        try {
          const parsed = JSON.parse(row.bandsJson) as EqualizerBand[];
          if (Array.isArray(parsed)) bands = normalizeEqBands(parsed);
        } catch {
          // ignore
        }
        return { name: row.name, isBuiltin: false, bands };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...builtin, ...customs];
  }

  getByName(name: string): EqPresetRecord | null {
    const trimmed = name.trim().toLowerCase();
    const canonical = resolveEqPresetAlias(name).toLowerCase();
    const all = this.list();
    return (
      all.find((p) => p.name.toLowerCase() === trimmed) ??
      all.find((p) => p.name.toLowerCase() === canonical) ??
      null
    );
  }

  save(name: string, bands: EqualizerBand[]): EqPresetRecord {
    const cleanName = name.trim();
    if (!cleanName) throw badRequest('Preset name cannot be empty', 'INVALID_PRESET_NAME');
    if (BUILTIN_EQ_NAMES.has(cleanName.toLowerCase())) {
      throw forbidden(`Cannot overwrite built-in EQ preset "${cleanName}"`, 'BUILTIN_PRESET_PROTECTED');
    }
    const normalized = normalizeEqBands(bands);
    const now = new Date().toISOString();
    const existing = this.rows.find((r) => r.name === cleanName);
    if (existing) {
      existing.bandsJson = JSON.stringify(normalized);
      existing.updatedAt = now;
    } else {
      this.rows.push({ name: cleanName, bandsJson: JSON.stringify(normalized), updatedAt: now });
    }
    this.persist();
    return { name: cleanName, isBuiltin: false, bands: normalized };
  }

  delete(name: string): boolean {
    const existing = this.getByName(name);
    if (!existing) return false;
    if (existing.isBuiltin) {
      throw forbidden(`Cannot delete built-in EQ preset "${existing.name}"`, 'BUILTIN_PRESET_PROTECTED');
    }
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.name.toLowerCase() !== existing.name.toLowerCase());
    if (this.rows.length === before) return false;
    this.persist();
    return true;
  }
}

// --- Session ---

export class SessionRepository {
  get(): PlaybackSession | null {
    const raw = storeGetJson<unknown>('session', null);
    if (!raw) return null;
    const parsed = PlaybackSessionSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  save(session: PlaybackSession): void {
    storeSetJson('session', session);
  }

  clear(): void {
    storeRemove('session');
  }
}

// --- App settings / guild (local profile) settings ---

export interface AppSettingsState {
  defaultVolume?: number;
  loudnessNormalization?: boolean;
  loudnessMode?: LoudnessMode;
  smoothVolumeRamp?: boolean;
  lanRemoteEnabled?: boolean;
  musicDir?: string;
  maxCacheSizeGb: CacheMaxSizeGb;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
}

export interface LocalProfileSettings {
  volume: number;
  loopMode: 'off' | 'track' | 'queue';
  autoplay: boolean;
  eqPreset: string;
  eqBands: EqualizerBand[];
  activeFilters: AudioFilterPreset[];
}

const APP_SETTINGS_KEY = 'appSettings';
const PROFILE_SETTINGS_KEY = 'profileSettings';

export function getAppSettings(): AppSettingsState {
  const stored = storeGetJson<Partial<AppSettingsState>>(APP_SETTINGS_KEY, {});
  return {
    maxCacheSizeGb: stored.maxCacheSizeGb === 1 || stored.maxCacheSizeGb === 10 || stored.maxCacheSizeGb === 3 || stored.maxCacheSizeGb === null
      ? stored.maxCacheSizeGb
      : 3,
    ...stored,
  };
}

export function patchAppSettings(patch: Partial<AppSettingsState>): AppSettingsState {
  const current = getAppSettings();
  const next: AppSettingsState = { ...current, ...patch };
  next.maxCacheSizeGb =
    patch.maxCacheSizeGb !== undefined ? patch.maxCacheSizeGb : current.maxCacheSizeGb;
  storeSetJson(APP_SETTINGS_KEY, next);
  return next;
}

export function getProfileSettings(): LocalProfileSettings {
  const fallbackVolume = typeof getAppSettings().defaultVolume === 'number' ? getAppSettings().defaultVolume! : DEFAULT_VOLUME;
  const stored = storeGetJson<Partial<LocalProfileSettings>>(PROFILE_SETTINGS_KEY, {});
  const filterSet = new Set<string>(AUDIO_FILTER_PRESETS);
  return {
    volume: Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, typeof stored.volume === 'number' ? stored.volume : fallbackVolume)),
    loopMode: stored.loopMode === 'track' || stored.loopMode === 'queue' || stored.loopMode === 'off' ? stored.loopMode : 'off',
    autoplay: stored.autoplay !== undefined ? Boolean(stored.autoplay) : true,
    eqPreset: stored.eqPreset || 'flat',
    eqBands: Array.isArray(stored.eqBands) ? normalizeEqBands(stored.eqBands) : createFlatEqBands(),
    activeFilters: Array.isArray(stored.activeFilters)
      ? stored.activeFilters.filter((v): v is AudioFilterPreset => typeof v === 'string' && filterSet.has(v))
      : [],
  };
}

export function patchProfileSettings(patch: Partial<LocalProfileSettings>): LocalProfileSettings {
  const current = getProfileSettings();
  const next: LocalProfileSettings = {
    volume:
      patch.volume !== undefined
        ? Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(patch.volume)))
        : current.volume,
    loopMode: patch.loopMode ?? current.loopMode,
    autoplay: patch.autoplay ?? current.autoplay,
    eqPreset: patch.eqPreset ?? current.eqPreset,
    eqBands: patch.eqBands ? normalizeEqBands(patch.eqBands) : current.eqBands,
    activeFilters: patch.activeFilters ?? current.activeFilters,
  };
  storeSetJson(PROFILE_SETTINGS_KEY, next);
  return next;
}

// --- Discovery caches (dismissed + daily mix) ---

const DISMISSED_KEY = 'dismissedTracks';
const DAILY_MIX_KEY = 'dailyMixCache';

export function getDismissedIdentifiers(): Set<string> {
  const stored = storeGetJson<Array<{ id: string; dismissedAt: string }>>(DISMISSED_KEY, []);
  const set = new Set<string>();
  if (!Array.isArray(stored)) return set;
  for (const row of stored) {
    for (const variant of getEquivalentTrackIds(row.id)) set.add(variant);
  }
  return set;
}

export function addDismissedIdentifier(trackIdentifier: string): void {
  const id = trackIdentifier.trim();
  if (!id) return;
  const stored = storeGetJson<Array<{ id: string; dismissedAt: string }>>(DISMISSED_KEY, []);
  const list = Array.isArray(stored) ? stored : [];
  const now = new Date().toISOString();
  const existing = list.find((r) => r.id === id);
  if (existing) existing.dismissedAt = now;
  else list.push({ id, dismissedAt: now });
  storeSetJson(DISMISSED_KEY, list);
}

export function getCachedDailyMix(dateKey: string): DailyMix | null {
  const stored = storeGetJson<Record<string, DailyMix>>(DAILY_MIX_KEY, {});
  if (!stored || typeof stored !== 'object') return null;
  const mix = stored[dateKey];
  return mix && Array.isArray(mix.tracks) ? mix : null;
}

export function saveCachedDailyMix(mix: DailyMix): void {
  storeSetJson(DAILY_MIX_KEY, { [mix.dateKey]: mix });
}

export function clearCachedDailyMix(): void {
  storeRemove(DAILY_MIX_KEY);
}

// --- Artist profile cache ---

const ARTIST_CACHE_KEY = 'artistCache';

export function readArtistCache(
  artistKey: string,
): { payloadJson: string; expiresAt: number } | null {
  const stored = storeGetJson<Record<string, { payloadJson: string; expiresAt: number }>>(
    ARTIST_CACHE_KEY,
    {},
  );
  const row = stored?.[artistKey];
  if (!row || typeof row.expiresAt !== 'number' || row.expiresAt <= Date.now()) return null;
  return row;
}

export function writeArtistCache(artistKey: string, payloadJson: string, expiresAt: number): void {
  const stored = storeGetJson<Record<string, { payloadJson: string; expiresAt: number }>>(
    ARTIST_CACHE_KEY,
    {},
  );
  const next = stored && typeof stored === 'object' ? stored : {};
  next[artistKey] = { payloadJson, expiresAt };
  storeSetJson(ARTIST_CACHE_KEY, next);
}
