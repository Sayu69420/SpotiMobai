import { create } from 'zustand';
import {
  getEquivalentTrackIds,
  type CachedTrackEntry,
  type DailyMix,
  type DiscoveryHomeResponse,
  type FavoriteEntry,
  type HistoryEntry,
  type LibraryUpdateKind,
  type ListeningStats,
  type LocalAudioFile,
  type Playlist,
  type PlaylistSummary,
  type Track,
} from '@kaijin-re-zero/shared';
import { apiClient } from '@/lib/apiClient';
import { useUiStore } from './useUiStore';

interface LibraryState {
  history: HistoryEntry[];
  favorites: FavoriteEntry[];
  favoriteIds: Record<string, true>;
  playlists: PlaylistSummary[];
  selectedPlaylist: Playlist | null;
  stats: ListeningStats | null;
  localFiles: LocalAudioFile[];
  localMusicDir: string;
  cachedTracks: CachedTrackEntry[];
  offlineById: Record<string, CachedTrackEntry>;
  downloadingIds: Record<string, true>;
  discovery: DiscoveryHomeResponse | null;

  loadingHistory: boolean;
  loadingFavorites: boolean;
  loadingPlaylists: boolean;
  loadingSelectedPlaylist: boolean;
  loadingLocal: boolean;
  loadingCachedTracks: boolean;
  rescanningLocal: boolean;
  loadingDiscovery: boolean;
  refreshingDailyMix: boolean;

  fetchAll: () => Promise<void>;
  handleLibraryUpdate: (kind: LibraryUpdateKind) => Promise<void>;
  fetchHistory: () => Promise<void>;
  fetchStats: () => Promise<void>;
  fetchFavorites: () => Promise<void>;
  fetchPlaylists: () => Promise<void>;
  fetchPlaylistDetail: (id: string) => Promise<Playlist | null>;
  fetchLocalFiles: (q?: string) => Promise<void>;
  fetchCachedTracks: () => Promise<void>;
  downloadTrack: (track: Track) => Promise<boolean>;
  removeOfflineTrack: (trackOrKey: Track | string) => Promise<boolean>;
  clearAllOfflineTracks: () => Promise<boolean>;
  clearListeningHistory: () => Promise<boolean>;
  rescanLocalFiles: () => Promise<void>;
  fetchDiscovery: () => Promise<void>;
  refreshDailyMix: () => Promise<DailyMix | null>;

  toggleFavorite: (track: Track) => Promise<boolean | null>;
  createPlaylist: (name: string, description?: string | null) => Promise<Playlist | null>;
  updatePlaylist: (
    id: string,
    patch: { name?: string; description?: string | null },
  ) => Promise<PlaylistSummary | null>;
  deletePlaylist: (id: string) => Promise<boolean>;
  addTrackToPlaylist: (playlistId: string, track: Track) => Promise<boolean>;
  removeTrackFromPlaylist: (playlistId: string, entryId: string) => Promise<boolean>;
  reorderPlaylistTracks: (
    playlistId: string,
    fromIndex: number,
    toIndex: number,
  ) => Promise<boolean>;
  importPlaylist: (url: string, name?: string) => Promise<Playlist | null>;
  dismissTrack: (track: Track) => Promise<boolean>;
}

const HOME_CACHE_STORAGE_KEY = 'SpotiMobai-home-cache-v1';

interface HomeLibraryCacheSnapshot {
  history: HistoryEntry[];
  favorites: FavoriteEntry[];
  playlists: PlaylistSummary[];
  stats: ListeningStats | null;
  discovery: DiscoveryHomeResponse | null;
}

function toFavoriteMap(items: FavoriteEntry[]): Record<string, true> {
  const map: Record<string, true> = {};
  for (const item of items) {
    map[item.identifier] = true;
  }
  return map;
}

function toOfflineMap(tracks: CachedTrackEntry[]): Record<string, CachedTrackEntry> {
  const map: Record<string, CachedTrackEntry> = {};
  for (const entry of tracks) {
    map[entry.cacheKey] = entry;
    for (const variant of getEquivalentTrackIds(entry.identifier)) {
      map[variant] = entry;
    }
    if (entry.uri) {
      map[entry.uri] = entry;
    }
  }
  return map;
}

export function findOfflineEntry(
  offlineById: Record<string, CachedTrackEntry>,
  track: Pick<Track, 'identifier' | 'uri'> | null | undefined,
): CachedTrackEntry | null {
  if (!track) return null;
  for (const variant of getEquivalentTrackIds(track.identifier)) {
    const hit = offlineById[variant];
    if (hit) return hit;
  }
  if (track.uri && offlineById[track.uri]) {
    return offlineById[track.uri];
  }
  return null;
}

export function isTrackDownloading(
  downloadingIds: Record<string, true>,
  track: Pick<Track, 'identifier' | 'uri'> | null | undefined,
): boolean {
  if (!track) return false;
  for (const variant of getEquivalentTrackIds(track.identifier)) {
    if (downloadingIds[variant]) return true;
  }
  if (track.uri && downloadingIds[track.uri]) return true;
  return false;
}

function hydrateHomeCache(): HomeLibraryCacheSnapshot {
  const empty: HomeLibraryCacheSnapshot = {
    history: [],
    favorites: [],
    playlists: [],
    stats: null,
    discovery: null,
  };
  if (typeof window === 'undefined' || !window.localStorage) {
    return empty;
  }
  try {
    const raw = window.localStorage.getItem(HOME_CACHE_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<HomeLibraryCacheSnapshot>;
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      history: Array.isArray(parsed.history) ? parsed.history : [],
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
      stats: parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : null,
      discovery:
        parsed.discovery && typeof parsed.discovery === 'object' ? parsed.discovery : null,
    };
  } catch {
    return empty;
  }
}

function persistHomeCache(state: Pick<
  LibraryState,
  'history' | 'favorites' | 'playlists' | 'stats' | 'discovery'
>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const snapshot: HomeLibraryCacheSnapshot = {
      history: state.history,
      favorites: state.favorites,
      playlists: state.playlists,
      stats: state.stats,
      discovery: state.discovery,
    };
    window.localStorage.setItem(HOME_CACHE_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or serialization errors
  }
}

const initialHomeCache = hydrateHomeCache();

export const useLibraryStore = create<LibraryState>((set, get) => ({
  history: initialHomeCache.history,
  favorites: initialHomeCache.favorites,
  favoriteIds: toFavoriteMap(initialHomeCache.favorites),
  playlists: initialHomeCache.playlists,
  selectedPlaylist: null,
  stats: initialHomeCache.stats,
  localFiles: [],
  localMusicDir: '',
  cachedTracks: [],
  offlineById: {},
  downloadingIds: {},
  discovery: initialHomeCache.discovery,

  loadingHistory: false,
  loadingFavorites: false,
  loadingPlaylists: false,
  loadingSelectedPlaylist: false,
  loadingLocal: false,
  loadingCachedTracks: false,
  rescanningLocal: false,
  loadingDiscovery: false,
  refreshingDailyMix: false,

  fetchAll: async () => {
    await Promise.allSettled([
      get().fetchHistory(),
      get().fetchStats(),
      get().fetchFavorites(),
      get().fetchPlaylists(),
      get().fetchLocalFiles(),
      get().fetchCachedTracks(),
      get().fetchDiscovery(),
    ]);
  },

  handleLibraryUpdate: async (kind) => {
    switch (kind) {
      case 'history':
        await Promise.allSettled([get().fetchHistory(), get().fetchStats()]);
        break;
      case 'favorites':
        await Promise.allSettled([get().fetchFavorites(), get().fetchStats()]);
        break;
      case 'playlists': {
        await Promise.allSettled([get().fetchPlaylists(), get().fetchStats()]);
        const current = get().selectedPlaylist;
        if (current) {
          await get().fetchPlaylistDetail(current.id);
        }
        break;
      }
      case 'local':
        await get().fetchLocalFiles();
        break;
    }
  },

  fetchHistory: async () => {
    set({ loadingHistory: true });
    try {
      const res = await apiClient.getHistory(30, true);
      set({ history: res.items });
      persistHomeCache(get());
    } catch {
      // Keep last known state
    } finally {
      set({ loadingHistory: false });
    }
  },

  fetchStats: async () => {
    try {
      const stats = await apiClient.getStats(12);
      set({ stats });
      persistHomeCache(get());
    } catch {
      // Non-fatal
    }
  },

  fetchFavorites: async () => {
    set({ loadingFavorites: true });
    try {
      const res = await apiClient.getFavorites();
      set({ favorites: res.items, favoriteIds: toFavoriteMap(res.items) });
      persistHomeCache(get());
    } catch {
      // Keep last known state
    } finally {
      set({ loadingFavorites: false });
    }
  },

  fetchPlaylists: async () => {
    set({ loadingPlaylists: true });
    try {
      const res = await apiClient.getPlaylists();
      set({ playlists: res.playlists });
      persistHomeCache(get());
    } catch {
      // Keep last known state
    } finally {
      set({ loadingPlaylists: false });
    }
  },

  fetchPlaylistDetail: async (id) => {
    set({ loadingSelectedPlaylist: true });
    try {
      const playlist = await apiClient.getPlaylist(id);
      set({ selectedPlaylist: playlist });
      return playlist;
    } catch {
      set({ selectedPlaylist: null });
      return null;
    } finally {
      set({ loadingSelectedPlaylist: false });
    }
  },

  fetchLocalFiles: async (q) => {
    set({ loadingLocal: true });
    try {
      const res = await apiClient.getLocalFiles(q);
      set({ localFiles: res.files, localMusicDir: res.musicDir });
    } catch {
      // Non-fatal
    } finally {
      set({ loadingLocal: false });
    }
  },

  fetchCachedTracks: async () => {
    set({ loadingCachedTracks: true });
    try {
      const res = await apiClient.getCachedTracks();
      set({
        cachedTracks: res.tracks,
        offlineById: toOfflineMap(res.tracks),
      });
    } catch {
      // Non-fatal
    } finally {
      set({ loadingCachedTracks: false });
    }
  },

  downloadTrack: async (track) => {
    if (track.source === 'local' || track.localPath) {
      useUiStore.getState().pushToast('info', 'This track is already stored locally on your device.');
      return false;
    }
    if (track.isStream) {
      useUiStore.getState().pushToast('info', 'Live streams cannot be downloaded for offline playback.');
      return false;
    }
    if (isTrackDownloading(get().downloadingIds, track)) {
      return false;
    }
    if (findOfflineEntry(get().offlineById, track)) {
      useUiStore.getState().pushToast('info', `"${track.title}" is already saved for offline playback.`);
      return true;
    }

    const keys = Array.from(
      new Set([
        ...getEquivalentTrackIds(track.identifier),
        ...(track.uri ? [track.uri] : []),
      ]),
    );

    set((state) => {
      const next = { ...state.downloadingIds };
      for (const k of keys) next[k] = true;
      return { downloadingIds: next };
    });

    try {
      const saved = await apiClient.downloadTrackOffline(track);
      set((state) => {
        const nextTracks = [
          saved,
          ...state.cachedTracks.filter((t) => t.cacheKey !== saved.cacheKey),
        ];
        return {
          cachedTracks: nextTracks,
          offlineById: toOfflineMap(nextTracks),
        };
      });
      useUiStore
        .getState()
        .pushToast('success', `Downloaded "${track.title}" for offline playback`);
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(
          'error',
          err instanceof Error ? err.message : `Could not download "${track.title}"`,
        );
      return false;
    } finally {
      set((state) => {
        const next = { ...state.downloadingIds };
        for (const k of keys) delete next[k];
        return { downloadingIds: next };
      });
    }
  },

  removeOfflineTrack: async (trackOrKey) => {
    const existing =
      typeof trackOrKey === 'string'
        ? get().cachedTracks.find(
            (t) => t.cacheKey === trackOrKey || t.identifier === trackOrKey,
          ) ?? null
        : findOfflineEntry(get().offlineById, trackOrKey);

    const key =
      existing?.cacheKey ??
      (typeof trackOrKey === 'string' ? trackOrKey : trackOrKey.identifier);

    try {
      await apiClient.deleteOfflineTrack(key);
      set((state) => {
        const nextTracks = state.cachedTracks.filter(
          (t) => t.cacheKey !== key && t.identifier !== key,
        );
        return {
          cachedTracks: nextTracks,
          offlineById: toOfflineMap(nextTracks),
        };
      });
      const label = existing?.title ?? (typeof trackOrKey === 'string' ? 'Track' : trackOrKey.title);
      useUiStore.getState().pushToast('info', `Removed "${label}" from offline downloads`);
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(
          'error',
          err instanceof Error ? err.message : 'Could not remove offline download',
        );
      return false;
    }
  },

  clearAllOfflineTracks: async () => {
    try {
      await apiClient.clearOfflineTracks();
      set({ cachedTracks: [], offlineById: {} });
      useUiStore.getState().pushToast('info', 'Cleared all offline downloads');
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(
          'error',
          err instanceof Error ? err.message : 'Could not clear offline downloads',
        );
      return false;
    }
  },

  clearListeningHistory: async () => {
    try {
      const res = await apiClient.clearHistory();
      set({ history: [], discovery: null });
      if (typeof window !== 'undefined' && window.localStorage) {
        try {
          window.localStorage.removeItem(HOME_CACHE_STORAGE_KEY);
        } catch {
          // Ignore storage error
        }
      }
      await Promise.allSettled([get().fetchStats(), get().fetchDiscovery()]);
      useUiStore
        .getState()
        .pushToast(
          'success',
          res.deletedCount > 0
            ? `Cleared ${res.deletedCount} listening history entries`
            : 'Listening history cleared',
        );
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast(
          'error',
          err instanceof Error ? err.message : 'Failed to clear listening history',
        );
      return false;
    }
  },

  rescanLocalFiles: async () => {
    set({ rescanningLocal: true });
    try {
      const res = await apiClient.rescanLocalFiles();
      set({ localFiles: res.files });
      useUiStore
        .getState()
        .pushToast('success', `Scanned ${res.count} local audio ${res.count === 1 ? 'file' : 'files'}`);
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Failed to rescan local folder');
    } finally {
      set({ rescanningLocal: false });
    }
  },

  fetchDiscovery: async () => {
    set({ loadingDiscovery: true });
    try {
      const discovery = await apiClient.getDiscoveryHome();
      set({ discovery });
      persistHomeCache(get());
    } catch {
      // Non-fatal if Kaijin is older or offline
    } finally {
      set({ loadingDiscovery: false });
    }
  },

  refreshDailyMix: async () => {
    set({ refreshingDailyMix: true });
    try {
      const dailyMix = await apiClient.refreshDailyMix();
      set((state) => ({
        discovery: state.discovery
          ? { ...state.discovery, dailyMix }
          : { dailyMix, becauseYouListened: null, rediscover: [] },
      }));
      persistHomeCache(get());
      useUiStore.getState().pushToast('success', 'Daily Mix refreshed');
      return dailyMix;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not refresh Daily Mix');
      return null;
    } finally {
      set({ refreshingDailyMix: false });
    }
  },

  toggleFavorite: async (track) => {
    try {
      const res = await apiClient.toggleFavorite({ track });
      set((state) => {
        const nextIds = { ...state.favoriteIds };
        let nextFavorites = state.favorites;
        if (res.isFavorited) {
          nextIds[track.identifier] = true;
          const entry: FavoriteEntry = res.item ?? {
            ...track,
            favoritedAt: new Date().toISOString(),
          };
          nextFavorites = [
            entry,
            ...state.favorites.filter((f) => f.identifier !== track.identifier),
          ];
        } else {
          delete nextIds[track.identifier];
          nextFavorites = state.favorites.filter((f) => f.identifier !== track.identifier);
        }
        return { favoriteIds: nextIds, favorites: nextFavorites };
      });
      persistHomeCache(get());
      useUiStore
        .getState()
        .pushToast(
          'info',
          res.isFavorited ? `Saved "${track.title}" to Favorites` : `Removed "${track.title}" from Favorites`,
        );
      return res.isFavorited;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not update favorite');
      return null;
    }
  },

  createPlaylist: async (name, description) => {
    try {
      const created = await apiClient.createPlaylist({
        name: name.trim(),
        description: description?.trim() || null,
      });
      await get().fetchPlaylists();
      set({ selectedPlaylist: created });
      useUiStore.getState().pushToast('success', `Created playlist "${created.name}"`);
      return created;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not create playlist');
      return null;
    }
  },

  updatePlaylist: async (id, patch) => {
    try {
      const updated = await apiClient.updatePlaylist(id, patch);
      set((state) => ({
        playlists: state.playlists.map((p) => (p.id === id ? updated : p)),
        selectedPlaylist:
          state.selectedPlaylist && state.selectedPlaylist.id === id
            ? { ...state.selectedPlaylist, ...updated }
            : state.selectedPlaylist,
      }));
      useUiStore.getState().pushToast('success', `Updated "${updated.name}"`);
      return updated;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not update playlist');
      return null;
    }
  },

  deletePlaylist: async (id) => {
    try {
      await apiClient.deletePlaylist(id);
      set((state) => ({
        playlists: state.playlists.filter((p) => p.id !== id),
        selectedPlaylist: state.selectedPlaylist?.id === id ? null : state.selectedPlaylist,
      }));
      useUiStore.getState().pushToast('info', 'Playlist deleted');
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not delete playlist');
      return false;
    }
  },

  addTrackToPlaylist: async (playlistId, track) => {
    try {
      const updated = await apiClient.addPlaylistTracks(playlistId, { track });
      set((state) => ({
        playlists: state.playlists.map((p) =>
          p.id === playlistId
            ? {
                ...p,
                trackCount: updated.trackCount,
                totalDurationMs: updated.totalDurationMs,
                coverUrl: updated.coverUrl,
                updatedAt: updated.updatedAt,
              }
            : p,
        ),
        selectedPlaylist: state.selectedPlaylist?.id === playlistId ? updated : state.selectedPlaylist,
      }));
      useUiStore
        .getState()
        .pushToast('success', `Added "${track.title}" to "${updated.name}"`);
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not add track to playlist');
      return false;
    }
  },

  removeTrackFromPlaylist: async (playlistId, entryId) => {
    try {
      const updated = await apiClient.removePlaylistTrack(playlistId, entryId);
      set((state) => ({
        playlists: state.playlists.map((p) =>
          p.id === playlistId
            ? {
                ...p,
                trackCount: updated.trackCount,
                totalDurationMs: updated.totalDurationMs,
                coverUrl: updated.coverUrl,
                updatedAt: updated.updatedAt,
              }
            : p,
        ),
        selectedPlaylist: state.selectedPlaylist?.id === playlistId ? updated : state.selectedPlaylist,
      }));
      return true;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not remove track');
      return false;
    }
  },

  reorderPlaylistTracks: async (playlistId, fromIndex, toIndex) => {
    if (fromIndex === toIndex) return true;
    const prevSelected = get().selectedPlaylist;
    if (prevSelected && prevSelected.id === playlistId) {
      const copy = [...prevSelected.tracks];
      const [moved] = copy.splice(fromIndex, 1);
      if (moved) {
        copy.splice(toIndex, 0, moved);
        set({
          selectedPlaylist: {
            ...prevSelected,
            tracks: copy.map((t, idx) => ({ ...t, position: idx })),
          },
        });
      }
    }
    try {
      const updated = await apiClient.reorderPlaylistTracks(playlistId, { fromIndex, toIndex });
      set({ selectedPlaylist: updated });
      return true;
    } catch (err) {
      if (prevSelected && prevSelected.id === playlistId) {
        set({ selectedPlaylist: prevSelected });
      }
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Could not reorder playlist');
      return false;
    }
  },

  importPlaylist: async (url, name) => {
    try {
      const imported = await apiClient.importPlaylist({
        url: url.trim(),
        name: name?.trim() || undefined,
      });
      await get().fetchPlaylists();
      set({ selectedPlaylist: imported });
      useUiStore
        .getState()
        .pushToast(
          'success',
          `Imported "${imported.name}" (${imported.trackCount} ${imported.trackCount === 1 ? 'track' : 'tracks'})`,
        );
      return imported;
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', err instanceof Error ? err.message : 'Playlist import failed');
      return null;
    }
  },

  dismissTrack: async (track) => {
    const id = track.identifier;
    // Optimistically remove from Home shelves immediately
    set((state) => {
      const nextHistory = state.history.filter((h) => h.identifier !== id);
      const nextDiscovery = state.discovery
        ? {
            dailyMix: {
              ...state.discovery.dailyMix,
              tracks: state.discovery.dailyMix.tracks.filter((t) => t.identifier !== id),
            },
            becauseYouListened: state.discovery.becauseYouListened
              ? {
                  ...state.discovery.becauseYouListened,
                  tracks: state.discovery.becauseYouListened.tracks.filter(
                    (t) => t.identifier !== id,
                  ),
                }
              : null,
            rediscover: state.discovery.rediscover.filter((t) => t.identifier !== id),
          }
        : null;
      persistHomeCache({
        history: nextHistory,
        favorites: state.favorites,
        playlists: state.playlists,
        stats: state.stats,
        discovery: nextDiscovery,
      });
      return { history: nextHistory, discovery: nextDiscovery };
    });

    try {
      await apiClient.dismissTrack(id);
      useUiStore.getState().pushToast('info', 'Removed from Homepage recommendations');
      return true;
    } catch {
      useUiStore.getState().pushToast('warning', 'Removed locally (bridge offline)');
      return false;
    }
  },
}));
