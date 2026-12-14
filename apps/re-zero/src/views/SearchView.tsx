import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FolderOpen,
  HardDrive,
  ListEnd,
  ListPlus,
  Loader2,
  Play,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { LocalAudioFile, SearchResult, SearchSource, Track } from '@kaijin-re-zero/shared';
import { ArtworkImage } from '@/components/ArtworkImage';
import { SourceBrandMark } from '@/components/BrandIcons';
import { TrackRow } from '@/components/TrackRow';
import { apiClient } from '@/lib/apiClient';
import { formatFileSize, formatTime } from '@/lib/format';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';

type SearchTabSource = 'youtube' | 'ytmusic' | 'spotify' | 'soundcloud' | 'local';

const SOURCE_CHIPS: Array<{ id: SearchTabSource; label: string }> = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'ytmusic', label: 'YT Music' },
  { id: 'spotify', label: 'Spotify' },
  { id: 'soundcloud', label: 'SoundCloud' },
  { id: 'local', label: 'Local PC' },
];

const CLIENT_CACHE_TTL_MS = 20 * 60 * 1000;
const CLIENT_CACHE_MAX = 100;
const clientSearchCache = new Map<string, { result: SearchResult; expiresAt: number }>();

function getClientCachedSearch(key: string): SearchResult | null {
  const entry = clientSearchCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    clientSearchCache.delete(key);
    return null;
  }
  clientSearchCache.delete(key);
  clientSearchCache.set(key, entry);
  return entry.result;
}

function setClientCachedSearch(key: string, result: SearchResult): void {
  if (clientSearchCache.has(key)) {
    clientSearchCache.delete(key);
  } else if (clientSearchCache.size >= CLIENT_CACHE_MAX) {
    const oldest = clientSearchCache.keys().next().value;
    if (oldest !== undefined) clientSearchCache.delete(oldest);
  }
  clientSearchCache.set(key, { result, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
}

function localFileToTrack(file: LocalAudioFile): Track {
  return {
    encoded: '',
    identifier: file.id,
    title: file.title,
    author: file.artist || 'Local Audio',
    durationMs: file.durationMs,
    isStream: false,
    isSeekable: true,
    uri: null,
    artworkUrl: file.artworkUrl,
    source: 'local',
    isrc: null,
    localPath: file.relativePath,
    requester: null,
  };
}

interface SearchViewProps {
  initialQuery?: string;
}

export const SearchView: React.FC<SearchViewProps> = ({ initialQuery = '' }) => {
  const [query, setQuery] = useState(initialQuery);
  const [source, setSource] = useState<SearchTabSource>('youtube');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const history = useLibraryStore((s) => s.history);
  const favorites = useLibraryStore((s) => s.favorites);
  const localFiles = useLibraryStore((s) => s.localFiles);
  const localMusicDir = useLibraryStore((s) => s.localMusicDir);
  const loadingLocal = useLibraryStore((s) => s.loadingLocal);
  const rescanningLocal = useLibraryStore((s) => s.rescanningLocal);
  const fetchLocalFiles = useLibraryStore((s) => s.fetchLocalFiles);
  const rescanLocalFiles = useLibraryStore((s) => s.rescanLocalFiles);

  const currentTrackId = usePlayerStore((s) => s.player.currentTrack?.identifier ?? null);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const playTracks = usePlayerStore((s) => s.playTracks);
  const prefetchTrack = usePlayerStore((s) => s.prefetchTrack);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (source === 'local') {
      void fetchLocalFiles();
    }
  }, [source, fetchLocalFiles]);

  const trimmedQuery = query.trim();
  const isDirectUrl = /^https?:\/\//i.test(trimmedQuery);

  // Stage 1 (< 10ms): Instant synchronous matches from local library (favorites, local PC, history)
  const instantLibraryMatches = useMemo<Track[]>(() => {
    if (source === 'local' || isDirectUrl || trimmedQuery.length < 2) return [];
    const q = trimmedQuery.toLowerCase();
    const matches: Track[] = [];
    const seen = new Set<string>();

    const pushIfMatch = (t: Track) => {
      if (matches.length >= 6 || seen.has(t.identifier)) return;
      if (t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q)) {
        seen.add(t.identifier);
        matches.push(t);
      }
    };

    for (const fav of favorites) pushIfMatch(fav);
    for (const file of localFiles) {
      if (
        file.title.toLowerCase().includes(q) ||
        file.artist.toLowerCase().includes(q) ||
        file.filename.toLowerCase().includes(q)
      ) {
        pushIfMatch(localFileToTrack(file));
      }
    }
    for (const entry of history) pushIfMatch(entry);

    return matches;
  }, [source, isDirectUrl, trimmedQuery, favorites, localFiles, history]);

  // Stage 2 (Live Remote): Fast 150ms debounce + AbortController + 20m client cache
  useEffect(() => {
    if (source === 'local') return;
    if (!trimmedQuery) {
      abortRef.current?.abort();
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }

    const effectiveSource: SearchSource = isDirectUrl ? 'url' : source;
    const cacheKey = `${effectiveSource}::${trimmedQuery.toLowerCase().replace(/\s+/g, ' ')}`;

    // 0ms client cache hit
    if (!isDirectUrl) {
      const cached = getClientCachedSearch(cacheKey);
      if (cached) {
        abortRef.current?.abort();
        setResult(cached);
        setError(null);
        setLoading(false);
        return;
      }
    }

    // Cancel any superseded in-flight request immediately on keystroke
    abortRef.current?.abort();

    const timer = window.setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      setError(null);

      void apiClient
        .search(trimmedQuery, effectiveSource, 15, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          if (!isDirectUrl && res.tracks.length > 0) {
            setClientCachedSearch(cacheKey, res);
          }
          setResult(res);
          setLoading(false);
        })
        .catch((err) => {
          if (
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            return;
          }
          setError(err instanceof Error ? err.message : 'Search failed');
          setLoading(false);
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
    };
  }, [trimmedQuery, source, isDirectUrl]);

  const handleImmediateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (source === 'local' || !trimmedQuery) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    const effectiveSource: SearchSource = isDirectUrl ? 'url' : source;
    const cacheKey = `${effectiveSource}::${trimmedQuery.toLowerCase().replace(/\s+/g, ' ')}`;

    void apiClient
      .search(trimmedQuery, effectiveSource, 15, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!isDirectUrl && res.tracks.length > 0) {
          setClientCachedSearch(cacheKey, res);
        }
        setResult(res);
        setLoading(false);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : 'Search failed');
        setLoading(false);
      });
  };

  const filteredLocalFiles = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return localFiles;
    return localFiles.filter(
      (f) =>
        f.title.toLowerCase().includes(q) ||
        f.artist.toLowerCase().includes(q) ||
        (f.album && f.album.toLowerCase().includes(q)) ||
        f.filename.toLowerCase().includes(q),
    );
  }, [localFiles, trimmedQuery]);

  // Deduplicate live remote results against Stage 1 instant library matches
  const dedupedRemoteTracks = useMemo(() => {
    if (!result?.tracks) return [];
    if (instantLibraryMatches.length === 0) return result.tracks;
    const localIds = new Set(instantLibraryMatches.map((t) => t.identifier));
    return result.tracks.filter((t) => !localIds.has(t.identifier));
  }, [result, instantLibraryMatches]);

  const handlePlayLocal = (file: LocalAudioFile, mode: 'now' | 'next' | 'end') => {
    // Stream directly without a /api/search round-trip
    void playTrack(localFileToTrack(file), mode);
  };

  const hasAnyRemoteResults =
    instantLibraryMatches.length > 0 || (result && result.tracks.length > 0);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Sticky Search Header */}
      <div className="shrink-0 border-b border-black/[0.06] px-8 pt-6 pb-4 dark:border-white/[0.08]">
        <div className="mx-auto max-w-[1060px]">
          <form onSubmit={handleImmediateSubmit} className="relative flex items-center">
            <Search
              size={18}
              className="pointer-events-none absolute left-4 text-[#6E6E73] dark:text-[#98989F]"
            />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                source === 'local'
                  ? 'Filter local MP3, FLAC, WAV, OGG tracks…'
                  : 'Search songs, artists, or paste a YouTube / Spotify / SoundCloud URL…'
              }
              className="h-12 w-full rounded-full border border-black/[0.08] bg-[#F5F5F7] pl-11 pr-11 text-[14px] font-medium text-[#111111] outline-none transition placeholder:text-[#6E6E73] focus:border-black/25 focus:bg-white dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#F5F5F7] dark:placeholder:text-[#98989F] dark:focus:border-white/25 dark:focus:bg-[#202024]"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  abortRef.current?.abort();
                  setQuery('');
                  setResult(null);
                  setError(null);
                  setLoading(false);
                  inputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="absolute right-3 flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
              >
                <X size={15} />
              </button>
            )}
          </form>

          {/* Source Filter Chips */}
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {SOURCE_CHIPS.map((chip) => {
                const active = source === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setSource(chip.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold transition ${
                      active
                        ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                        : 'bg-black/[0.045] text-[#6E6E73] hover:bg-black/[0.08] hover:text-[#111111] dark:bg-white/[0.07] dark:text-[#98989F] dark:hover:bg-white/[0.12] dark:hover:text-white'
                    }`}
                  >
                    <SourceBrandMark source={chip.id} size={13} />
                    {chip.label}
                  </button>
                );
              })}

              {isDirectUrl && source !== 'local' && (
                <span className="ml-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                  Direct URL Mode
                </span>
              )}

              {/* Subtle inline searching indicator (never flashes away Stage 1 results) */}
              {loading && source !== 'local' && (
                <span className="ml-1.5 inline-flex items-center gap-1.5 rounded-full bg-black/[0.045] px-2.5 py-1 text-[11.5px] font-medium text-[#6E6E73] dark:bg-white/[0.07] dark:text-[#98989F]">
                  <Loader2 size={12} className="animate-spin" />
                  Searching {isDirectUrl ? 'link' : SOURCE_CHIPS.find((c) => c.id === source)?.label}…
                </span>
              )}
            </div>

            {source === 'local' && (
              <button
                type="button"
                disabled={rescanningLocal}
                onClick={() => void rescanLocalFiles()}
                className="flex items-center gap-1.5 rounded-full bg-black/[0.05] px-3.5 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
              >
                <RefreshCw size={13} className={rescanningLocal ? 'animate-spin' : ''} />
                Rescan Folder
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Results Area */}
      <div className="rz-scroll flex-1 overflow-y-auto px-8 py-5">
        <div className="mx-auto max-w-[1060px]">
          {source === 'local' ? (
            <div className="flex flex-col gap-3">
              {/* Local directory info bar */}
              <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#F6F6F8] px-4 py-2.5 text-[12px] text-[#6E6E73] dark:bg-white/[0.04] dark:text-[#98989F]">
                <div className="flex min-w-0 items-center gap-2">
                  <FolderOpen size={15} className="shrink-0" />
                  <span className="truncate font-mono text-[11.5px]">
                    {localMusicDir || './music'}
                  </span>
                </div>
                <span className="shrink-0 font-semibold">
                  {filteredLocalFiles.length}{' '}
                  {filteredLocalFiles.length === 1 ? 'track' : 'tracks'}
                </span>
              </div>

              {loadingLocal && localFiles.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-[#6E6E73] dark:text-[#98989F]">
                  <Loader2 size={18} className="animate-spin" />
                  Loading local audio library…
                </div>
              ) : filteredLocalFiles.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                  <HardDrive size={32} className="text-[#6E6E73]/40 dark:text-[#98989F]/40" />
                  <p className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    {localFiles.length === 0
                      ? 'No local audio files found'
                      : 'No local tracks match your filter'}
                  </p>
                  <p className="max-w-[360px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                    Drop <code className="font-mono">.mp3</code>,{' '}
                    <code className="font-mono">.flac</code>,{' '}
                    <code className="font-mono">.wav</code>, or{' '}
                    <code className="font-mono">.ogg</code> files into your music folder and click
                    Rescan.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {filteredLocalFiles.map((file, idx) => (
                    <div
                      key={file.id}
                      className="group flex items-center gap-3 rounded-2xl px-2.5 py-2 transition hover:bg-black/[0.035] dark:hover:bg-white/[0.05]"
                    >
                      <span className="w-6 text-center text-[12px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
                        {idx + 1}
                      </span>

                      <button
                        type="button"
                        onClick={() => handlePlayLocal(file, 'now')}
                        className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl"
                      >
                        <ArtworkImage
                          src={file.artworkUrl}
                          alt={file.title}
                          className="h-full w-full"
                          iconSize={18}
                        />
                        <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                          <Play size={16} fill="currentColor" className="translate-x-[1px]" />
                        </span>
                      </button>

                      <div
                        className="min-w-0 flex-1"
                        onDoubleClick={() => handlePlayLocal(file, 'now')}
                      >
                        <p className="truncate text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          {file.title}
                        </p>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#6E6E73] dark:text-[#98989F]">
                          <span className="truncate">{file.artist}</span>
                          {file.album && (
                            <>
                              <span className="opacity-40">•</span>
                              <span className="truncate">{file.album}</span>
                            </>
                          )}
                          <span className="opacity-40">•</span>
                          <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-[1px] text-[10px] font-bold uppercase dark:bg-white/[0.09]">
                            {file.format}
                          </span>
                          <span className="shrink-0 text-[11px] opacity-75">
                            {formatFileSize(file.sizeBytes)}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handlePlayLocal(file, 'next')}
                          title="Play Next"
                          className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
                        >
                          <ListPlus size={15} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePlayLocal(file, 'end')}
                          title="Add to Queue"
                          className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-white"
                        >
                          <ListEnd size={15} />
                        </button>
                        <span className="w-11 text-right text-[12px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
                          {formatTime(file.durationMs)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : !trimmedQuery ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-24 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.045] text-[#6E6E73] dark:bg-white/[0.07] dark:text-[#98989F]">
                <Search size={22} />
              </div>
              <p className="text-[15px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                Search across your music sources
              </p>
              <p className="max-w-[380px] text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                Type any song title, artist, or paste a Spotify, YouTube, or SoundCloud link to play
                instantly in Spotibai or Kaijin.
              </p>
            </div>
          ) : error && !hasAnyRemoteResults ? (
            <div className="rounded-2xl border border-rose-500/20 bg-rose-500/5 px-5 py-4 text-[13px] text-rose-700 dark:text-rose-300">
              {error}
            </div>
          ) : hasAnyRemoteResults ? (
            <div className="flex flex-col gap-5">
              {/* Stage 1: Instant Library Matches (< 10ms) */}
              {instantLibraryMatches.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="px-2.5 text-[11px] font-bold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                    From Your Library
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {instantLibraryMatches.map((track, idx) => (
                      <div
                        key={`instant-${track.identifier}-${idx}`}
                        onMouseEnter={() => prefetchTrack(track)}
                      >
                        <TrackRow
                          track={track}
                          index={idx}
                          isCurrent={currentTrackId === track.identifier}
                          onPlayNow={() => void playTrack(track, 'now')}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Stage 2: Live Remote Results */}
              {result && result.loadType === 'playlist' && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-black/[0.06] bg-[#F6F6F8] px-4 py-3 dark:border-white/[0.08] dark:bg-white/[0.04]">
                  <div className="min-w-0">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                      Playlist Resolved
                    </p>
                    <p className="truncate text-[14.5px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                      {result.playlistName || 'Imported Playlist'} ({result.tracks.length} tracks)
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void playTracks(result.tracks, 'now')}
                      className="flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
                    >
                      <Play size={13} fill="currentColor" />
                      Play All
                    </button>
                    <button
                      type="button"
                      onClick={() => void playTracks(result.tracks, 'end')}
                      className="flex items-center gap-1.5 rounded-full bg-black/[0.055] px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111111] transition hover:bg-black/[0.09] dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                    >
                      <ListEnd size={13} />
                      Add All
                    </button>
                  </div>
                </div>
              )}

              {dedupedRemoteTracks.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {instantLibraryMatches.length > 0 && (
                    <div className="px-2.5 text-[11px] font-bold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                      {SOURCE_CHIPS.find((c) => c.id === source)?.label ?? 'Results'}
                    </div>
                  )}
                  <div className="flex flex-col gap-0.5">
                    {dedupedRemoteTracks.map((track, idx) => (
                      <div
                        key={`remote-${track.identifier}-${idx}`}
                        onMouseEnter={() => prefetchTrack(track)}
                      >
                        <TrackRow
                          track={track}
                          index={idx}
                          isCurrent={currentTrackId === track.identifier}
                          onPlayNow={() => void playTrack(track, 'now')}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center gap-2.5 py-24 text-[13.5px] font-medium text-[#6E6E73] dark:text-[#98989F]">
              <Loader2 size={18} className="animate-spin" />
              Searching {isDirectUrl ? 'direct link' : SOURCE_CHIPS.find((c) => c.id === source)?.label}…
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-1.5 py-24 text-center">
              <p className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                No matches found
              </p>
              <p className="text-[12.5px] text-[#6E6E73] dark:text-[#98989F]">
                Try switching the source filter chip or refining your search query.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
