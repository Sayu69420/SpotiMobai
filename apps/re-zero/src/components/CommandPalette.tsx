import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AUDIO_FILTER_PRESETS,
  sanitizeArtistName,
  sanitizeTrackTitle,
  stripEmojis,
  type AudioFilterPreset,
  type Track,
} from '@kaijin-re-zero/shared';
import {
  Bookmark,
  Home,
  ListEnd,
  ListMusic,
  ListPlus,
  Loader2,
  Minimize2,
  MoreHorizontal,
  Music2,
  Play,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  UserRound,
} from 'lucide-react';
import { useLiquidMorph } from '@/components/LiquidMorph';
import { apiClient } from '@/lib/apiClient';
import { computeContextMenuPosition } from '@/lib/contextMenuPosition';
import { formatTime } from '@/lib/format';
import {
  resolveQuickJumpEnterIntent,
  type QuickJumpEnterIntent,
} from '@/lib/quickJumpHelpers';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';
import { ArtworkImage } from './ArtworkImage';

export { resolveQuickJumpEnterIntent, type QuickJumpEnterIntent };

interface PaletteAction {
  id: string;
  section: string;
  label: string;
  sublabel?: string;
  icon: React.ReactNode;
  artworkUrl?: string | null;
  track?: Track;
  cleanArtist?: string;
  durationLabel?: string;
  run: () => void | Promise<void>;
}

interface PlaylistPickerState {
  track: Track;
  x: number;
  y: number;
}

const PICKER_EST_WIDTH = 228;
const PICKER_EST_HEIGHT = 220;

const FILTER_DISPLAY: Record<AudioFilterPreset, string> = {
  nightcore: 'Nightcore',
  slowed: 'Slowed + Reverb',
  '8d': '8D Audio',
  karaoke: 'Karaoke',
  vaporwave: 'Vaporwave',
};

export const CommandPalette: React.FC = () => {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const isMiniMode = useUiStore((s) => s.isMiniMode);
  const setIsMiniMode = useUiStore((s) => s.setIsMiniMode);
  const contextMenu = useUiStore((s) => s.contextMenu);
  const openTrackContextMenu = useUiStore((s) => s.openTrackContextMenu);
  const closeTrackContextMenu = useUiStore((s) => s.closeTrackContextMenu);

  const playlists = useLibraryStore((s) => s.playlists);
  const addTrackToPlaylist = useLibraryStore((s) => s.addTrackToPlaylist);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);

  const activeFilters = usePlayerStore((s) => s.player.filters.activePresets);
  const activeEqPreset = usePlayerStore((s) => s.player.filters.eqPreset);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const playPlaylist = usePlayerStore((s) => s.playPlaylist);
  const playDailyMix = usePlayerStore((s) => s.playDailyMix);
  const toggleFilter = usePlayerStore((s) => s.toggleFilter);
  const applyEq = usePlayerStore((s) => s.applyEq);

  const morph = useLiquidMorph({ intensity: 'subtle', duration: 0.16 });

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [searchTracks, setSearchTracks] = useState<Track[]>([]);
  const [searching, setSearching] = useState(false);

  // Anchored Playlist Picker popover for inline "Add to Playlist" row icon
  const [playlistPicker, setPlaylistPicker] = useState<PlaylistPickerState | null>(null);
  const [pickerSize, setPickerSize] = useState({ w: PICKER_EST_WIDTH, h: PICKER_EST_HEIGHT });
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [submittingPlaylist, setSubmittingPlaylist] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const playlistPickerRef = useRef<HTMLDivElement | null>(null);
  const newPlaylistInputRef = useRef<HTMLInputElement | null>(null);
  const lastNavWasKeyboardRef = useRef(false);
  const playlistPickerOpenRef = useRef(false);
  const wasOverlayOpenRef = useRef(false);
  const prevOpenRef = useRef(false);

  playlistPickerOpenRef.current = playlistPicker !== null;

  // Reset search state on open; clean up any open overlays when Quick Jump closes
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (open) {
      setQuery('');
      setSelectedIndex(0);
      setSearchTracks([]);
      setPlaylistPicker(null);
      setCreatingPlaylist(false);
      setNewPlaylistName('');
      const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(timer);
    }

    if (wasOpen) {
      setPlaylistPicker(null);
      setCreatingPlaylist(false);
      setNewPlaylistName('');
      if (useUiStore.getState().contextMenu !== null) {
        closeTrackContextMenu();
      }
    }
    return undefined;
  }, [open, closeTrackContextMenu]);

  // Keep TrackContextMenu and PlaylistPicker mutually exclusive
  useEffect(() => {
    if (contextMenu !== null && playlistPicker !== null) {
      setPlaylistPicker(null);
    }
  }, [contextMenu, playlistPicker]);

  // Restore keyboard focus to Quick Jump input when a context menu or playlist picker closes
  useEffect(() => {
    const overlayOpen = contextMenu !== null || playlistPicker !== null;
    if (wasOverlayOpenRef.current && !overlayOpen && open) {
      const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
      wasOverlayOpenRef.current = false;
      return () => window.clearTimeout(timer);
    }
    wasOverlayOpenRef.current = overlayOpen;
    return undefined;
  }, [contextMenu, playlistPicker, open]);

  // Reset inline playlist creation form whenever the picker changes target
  useEffect(() => {
    if (!playlistPicker) return;
    setCreatingPlaylist(false);
    setNewPlaylistName('');
    setSubmittingPlaylist(false);
  }, [playlistPicker]);

  useEffect(() => {
    if (!creatingPlaylist) return;
    const timer = window.setTimeout(() => newPlaylistInputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [creatingPlaylist]);

  useLayoutEffect(() => {
    if (!playlistPicker || !playlistPickerRef.current) return;
    const rect = playlistPickerRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setPickerSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
    }
  }, [playlistPicker, creatingPlaylist, playlists.length]);

  // Capture-phase dismissal & Esc ordering for the inline Playlist Picker popover
  useEffect(() => {
    if (!playlistPicker) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (playlistPickerRef.current && !playlistPickerRef.current.contains(e.target as Node)) {
        const target = e.target instanceof Element ? e.target : null;
        const trigger = target?.closest('[data-playlist-trigger-id]');
        if (
          e.button === 0 &&
          trigger?.getAttribute('data-playlist-trigger-id') === playlistPicker.track.identifier
        ) {
          // Let the same row's Add to Playlist trigger toggle it closed on click.
          return;
        }
        if (e.button === 0 && !target?.closest('[data-quick-jump-panel="true"]')) {
          // Clicking the Quick Jump backdrop closes ONLY the picker first.
          e.stopPropagation();
        }
        setPlaylistPicker(null);
      }
    };
    const handleBlur = () => setPlaylistPicker(null);
    const handleScroll = (e: Event) => {
      if (
        playlistPickerRef.current &&
        e.target instanceof Node &&
        playlistPickerRef.current.contains(e.target)
      ) {
        return;
      }
      setPlaylistPicker(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (creatingPlaylist) {
          setCreatingPlaylist(false);
        } else {
          setPlaylistPicker(null);
        }
      }
    };

    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [playlistPicker, creatingPlaylist]);

  // Bubble-phase window Esc fallback so 2nd Esc always closes Quick Jump even if focus left the input
  useEffect(() => {
    if (!open) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (useUiStore.getState().contextMenu !== null || playlistPickerOpenRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [open, setOpen]);

  // Debounced live track search when user types >= 2 chars
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchTracks([]);
      setSearching(false);
      return;
    }

    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiClient.search(trimmed, undefined, 10, ctrl.signal);
        setSearchTracks(res.tracks.slice(0, 8));
      } catch {
        // Ignore abort or offline error
      } finally {
        setSearching(false);
      }
    }, 150);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query]);

  const actions = useMemo<PaletteAction[]>(() => {
    const q = query.trim().toLowerCase();
    const list: PaletteAction[] = [];

    // 1. Live track search results
    for (const track of searchTracks) {
      const cleanArtist = sanitizeArtistName(track.author);
      const durationLabel = track.isStream ? 'LIVE' : formatTime(track.durationMs);
      list.push({
        id: `track:${track.identifier}`,
        section: 'Tracks',
        label: sanitizeTrackTitle(track.title, track.author),
        sublabel: `${cleanArtist} • ${durationLabel}`,
        icon: <Play size={14} />,
        artworkUrl: track.artworkUrl,
        track,
        cleanArtist,
        durationLabel,
        run: () => void playTrack(track, 'now'),
      });
    }

    // 2. Quick Actions & Views
    const quickItems: PaletteAction[] = [
      {
        id: 'action:daily-mix',
        section: 'Quick Actions',
        label: 'Play Daily Mix',
        sublabel: 'Personalized 24h mix',
        icon: <Music2 size={14} />,
        run: () => void playDailyMix(),
      },
      {
        id: 'action:mini-player',
        section: 'Quick Actions',
        label: isMiniMode ? 'Exit Mini-Player' : 'Toggle Mini-Player',
        sublabel: 'Always-on-top compact pill',
        icon: <Minimize2 size={14} />,
        run: async () => {
          const wc = window.reZero?.windowControls as unknown as {
            setMiniMode?: (m: boolean) => Promise<boolean>;
          };
          if (wc?.setMiniMode) {
            await wc.setMiniMode(!isMiniMode);
          } else {
            setIsMiniMode(!isMiniMode);
          }
        },
      },
      {
        id: 'nav:home',
        section: 'Navigation',
        label: 'Go to Home',
        icon: <Home size={14} />,
        run: () => pushRoute({ view: 'home' }),
      },
      {
        id: 'nav:search',
        section: 'Navigation',
        label: 'Go to Search',
        icon: <Search size={14} />,
        run: () => pushRoute({ view: 'search', initialQuery: query.trim() || undefined }),
      },
      {
        id: 'nav:library',
        section: 'Navigation',
        label: 'Go to Library',
        icon: <Bookmark size={14} />,
        run: () => pushRoute({ view: 'library', tab: 'liked', playlistId: null }),
      },
      {
        id: 'nav:settings',
        section: 'Navigation',
        label: 'Go to Settings',
        icon: <Settings size={14} />,
        run: () => pushRoute({ view: 'settings' }),
      },
    ];

    // 3. DSP Filters & Bass EQ
    const dspItems: PaletteAction[] = [
      {
        id: 'dsp:bass',
        section: 'Audio DSP & EQ',
        label:
          activeEqPreset.toLowerCase() === 'bass-boost'
            ? 'Disable Bass Boost EQ'
            : 'Enable Bass Boost EQ',
        sublabel: '15-band Equalizer preset',
        icon: <SlidersHorizontal size={14} />,
        run: () =>
          void applyEq({
            preset: activeEqPreset.toLowerCase() === 'bass-boost' ? 'flat' : 'bass-boost',
          }),
      },
      ...AUDIO_FILTER_PRESETS.map((preset) => {
        const active = activeFilters.includes(preset);
        return {
          id: `dsp:${preset}`,
          section: 'Audio DSP & EQ',
          label: `${active ? 'Disable' : 'Enable'} ${FILTER_DISPLAY[preset]}`,
          sublabel: active ? 'Currently active' : 'Audio DSP effect',
          icon: <SlidersHorizontal size={14} />,
          run: () => void toggleFilter(preset),
        };
      }),
      {
        id: 'dsp:reset',
        section: 'Audio DSP & EQ',
        label: 'Reset All Audio Filters & EQ',
        sublabel: 'Restore flat studio sound',
        icon: <SlidersHorizontal size={14} />,
        run: () => {
          void toggleFilter('reset');
          void applyEq({ preset: 'flat' });
        },
      },
    ];

    // 4. Playlists
    const playlistItems: PaletteAction[] = playlists.map((pl) => ({
      id: `pl:${pl.id}`,
      section: 'Playlists',
      label: stripEmojis(pl.name) || pl.name,
      sublabel: `${pl.trackCount} ${pl.trackCount === 1 ? 'track' : 'tracks'} • Play or open`,
      icon: <ListMusic size={14} />,
      artworkUrl: pl.coverUrl,
      run: () => void playPlaylist(pl.id, { mode: 'replace' }),
    }));

    const staticCandidates = [...quickItems, ...dspItems, ...playlistItems];
    const filteredStatic = q
      ? staticCandidates.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            (item.sublabel?.toLowerCase().includes(q) ?? false) ||
            item.section.toLowerCase().includes(q),
        )
      : staticCandidates.slice(0, 14);

    return [...list, ...filteredStatic];
  }, [
    query,
    searchTracks,
    isMiniMode,
    activeFilters,
    activeEqPreset,
    playlists,
    playTrack,
    playDailyMix,
    setIsMiniMode,
    pushRoute,
    applyEq,
    toggleFilter,
    playPlaylist,
  ]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, actions.length]);

  useEffect(() => {
    if (!open || !lastNavWasKeyboardRef.current) return;
    rowRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, open]);

  const navigateToArtist = useCallback(
    (artistName: string) => {
      setPlaylistPicker(null);
      closeTrackContextMenu();
      setOpen(false);
      pushRoute({ view: 'artist', artistName });
    },
    [closeTrackContextMenu, setOpen, pushRoute],
  );

  const executeAction = useCallback(
    (action: PaletteAction | undefined) => {
      if (!action) return;
      setPlaylistPicker(null);
      closeTrackContextMenu();
      setOpen(false);
      void action.run();
    },
    [closeTrackContextMenu, setOpen],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Do not intercept keys while TrackContextMenu or PlaylistPicker is open above Quick Jump
    if (useUiStore.getState().contextMenu !== null || playlistPickerOpenRef.current) {
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      lastNavWasKeyboardRef.current = true;
      setSelectedIndex((i) => (actions.length > 0 ? (i + 1) % actions.length : 0));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      lastNavWasKeyboardRef.current = true;
      setSelectedIndex((i) =>
        actions.length > 0 ? (i - 1 + actions.length) % actions.length : 0,
      );
      return;
    }
    if (e.key === 'Enter') {
      // Allow focused inline buttons (artist link or row icon actions) to handle Enter natively
      if (e.target !== inputRef.current && e.target instanceof HTMLButtonElement) {
        return;
      }
      const activeItem = actions[selectedIndex];
      if (!activeItem) return;
      e.preventDefault();

      const intent = resolveQuickJumpEnterIntent({
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        isTrack: Boolean(activeItem.track),
      });

      if (intent === 'queue-end' && activeItem.track) {
        void playTrack(activeItem.track, 'end');
        return;
      }
      if (intent === 'play-next' && activeItem.track) {
        void playTrack(activeItem.track, 'next');
        return;
      }
      executeAction(activeItem);
    }
  };

  const handleCreatePlaylistAndAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!playlistPicker || submittingPlaylist) return;
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    setSubmittingPlaylist(true);
    try {
      const created = await createPlaylist(trimmed);
      if (created) {
        await addTrackToPlaylist(created.id, playlistPicker.track);
      }
      setPlaylistPicker(null);
    } finally {
      setSubmittingPlaylist(false);
    }
  };

  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pickerPos = playlistPicker
    ? computeContextMenuPosition(
        playlistPicker.x,
        playlistPicker.y,
        pickerSize.w,
        pickerSize.h,
        viewportW,
        viewportH,
        10,
      )
    : { left: 0, top: 0, originX: 'left' as const, originY: 'top' as const };

  return (
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              if (useUiStore.getState().contextMenu !== null || playlistPickerOpenRef.current) {
                return;
              }
              setOpen(false);
            }}
            className="fixed inset-0 z-[90] flex items-start justify-center bg-black/35 px-4 pt-[11vh] backdrop-blur-[4px]"
          >
            <motion.div
              data-quick-jump-panel="true"
              role="dialog"
              aria-modal="true"
              aria-label="Quick Jump"
              initial={morph.initial}
              animate={morph.animate}
              exit={morph.exit}
              transition={morph.transition}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={handleKeyDown}
              className="rz-panel rz-popover flex w-full max-w-[620px] flex-col overflow-hidden rounded-[22px] text-[#111111] shadow-[0_24px_64px_-16px_rgba(0,0,0,0.3)] dark:text-[#F5F5F7] dark:shadow-[0_28px_72px_-16px_rgba(0,0,0,0.75)]"
            >
              {/* Search Input */}
              <div className="flex items-center gap-3 border-b border-black/[0.07] px-4 py-3.5 dark:border-white/[0.09]">
                <Search size={17} className="shrink-0 text-[#5A5A60] dark:text-[#A1A1AA]" />
                <input
                  ref={inputRef}
                  type="text"
                  role="combobox"
                  aria-expanded={open}
                  aria-controls="quick-jump-listbox"
                  aria-activedescendant={
                    actions[selectedIndex] ? `qj-opt-${selectedIndex}` : undefined
                  }
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search songs, playlists, DSP filters, or actions…"
                  className="min-w-0 flex-1 bg-transparent text-[14px] font-medium text-[#111111] outline-none placeholder:text-[#5A5A60] dark:text-[#F5F5F7] dark:placeholder:text-[#A1A1AA]"
                />
                {searching && (
                  <Loader2 size={15} className="shrink-0 animate-spin text-[#5A5A60] dark:text-[#A1A1AA]" />
                )}
                <kbd className="rounded-md bg-black/[0.06] px-1.5 py-0.5 text-[10.5px] font-semibold text-[#4B4B52] dark:bg-white/[0.1] dark:text-[#C4C4CC]">
                  ESC
                </kbd>
              </div>

              {/* Results List */}
              <div
                id="quick-jump-listbox"
                role="listbox"
                aria-label="Quick Jump results"
                className="rz-scroll max-h-[416px] overflow-y-auto overflow-x-hidden overscroll-contain p-2"
              >
                {actions.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center text-[#5A5A60] dark:text-[#A1A1AA]">
                    <Music2 size={22} className="opacity-45" />
                    <p className="text-[13px] font-medium">No matching commands or tracks</p>
                  </div>
                ) : (
                  actions.map((item, idx) => {
                    const active = idx === selectedIndex;
                    const showHeader = idx === 0 || actions[idx - 1].section !== item.section;
                    const isPlaylistPickerOpenForRow = Boolean(
                      item.track && playlistPicker?.track.identifier === item.track.identifier,
                    );
                    const isContextMenuOpenForRow = Boolean(
                      item.track && contextMenu?.track.identifier === item.track.identifier,
                    );
                    const rowHasOpenPopover =
                      isPlaylistPickerOpenForRow || isContextMenuOpenForRow;

                    return (
                      <React.Fragment key={item.id}>
                        {showHeader && (
                          <p className="px-2.5 pt-2 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[#5A5A60] dark:text-[#A1A1AA]">
                            {item.section}
                          </p>
                        )}
                        <div
                          ref={(el) => {
                            rowRefs.current[idx] = el;
                          }}
                          id={`qj-opt-${idx}`}
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => {
                            if (
                              useUiStore.getState().contextMenu !== null ||
                              playlistPickerOpenRef.current
                            ) {
                              return;
                            }
                            lastNavWasKeyboardRef.current = false;
                            setSelectedIndex(idx);
                          }}
                          onClick={() => executeAction(item)}
                          onContextMenu={
                            item.track
                              ? (e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setPlaylistPicker(null);
                                  setSelectedIndex(idx);
                                  openTrackContextMenu(item.track!, e.clientX, e.clientY, {
                                    allowDismissFromHome: false,
                                  });
                                }
                              : undefined
                          }
                          style={
                            active
                              ? {
                                  backgroundImage:
                                    'linear-gradient(90deg, color-mix(in srgb, var(--rz-accent, currentColor) 10%, transparent), transparent 68%)',
                                }
                              : undefined
                          }
                          className={`group relative flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors duration-150 ${
                            active
                              ? 'bg-black/[0.065] text-[#111111] ring-1 ring-inset ring-black/[0.11] dark:bg-white/[0.095] dark:text-[#F5F5F7] dark:ring-white/[0.14]'
                              : 'text-[#111111] hover:bg-black/[0.035] dark:text-[#F5F5F7] dark:hover:bg-white/[0.055]'
                          }`}
                        >
                          {active && (
                            <span
                              aria-hidden="true"
                              style={{ backgroundColor: 'var(--rz-accent, currentColor)' }}
                              className="pointer-events-none absolute top-2 bottom-2 left-0.5 w-[2.5px] rounded-full opacity-75"
                            />
                          )}

                          {item.artworkUrl !== undefined ? (
                            <div className="h-8 w-8 shrink-0 overflow-hidden rounded-lg ring-1 ring-black/[0.06] dark:ring-white/[0.08]">
                              <ArtworkImage
                                src={item.artworkUrl}
                                alt={item.label}
                                className="h-full w-full"
                                iconSize={14}
                              />
                            </div>
                          ) : (
                            <span
                              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
                                active
                                  ? 'bg-black/[0.08] text-[#111111] dark:bg-white/[0.14] dark:text-white'
                                  : 'bg-black/[0.05] text-[#111111] dark:bg-white/[0.08] dark:text-[#F5F5F7]'
                              }`}
                            >
                              {item.icon}
                            </span>
                          )}

                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-semibold leading-snug text-[#111111] dark:text-[#F5F5F7]">
                              {item.label}
                            </p>
                            {item.track && item.cleanArtist ? (
                              <div
                                className={`flex min-w-0 items-center gap-1.5 text-[11.5px] leading-tight ${
                                  active
                                    ? 'text-[#424248] dark:text-[#C8C8D0]'
                                    : 'text-[#5A5A60] dark:text-[#A1A1AA]'
                                }`}
                              >
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    navigateToArtist(item.cleanArtist!);
                                  }}
                                  title={`Go to ${item.cleanArtist}`}
                                  className="min-w-0 max-w-full cursor-pointer truncate text-left font-medium transition-colors hover:text-[#111111] hover:underline underline-offset-2 focus-visible:underline focus-visible:outline-none dark:hover:text-white"
                                >
                                  {item.cleanArtist}
                                </button>
                                {item.durationLabel && (
                                  <>
                                    <span aria-hidden="true" className="shrink-0 opacity-45">
                                      •
                                    </span>
                                    <span className="shrink-0 tabular-nums">
                                      {item.durationLabel}
                                    </span>
                                  </>
                                )}
                              </div>
                            ) : item.sublabel ? (
                              <p
                                className={`truncate text-[11.5px] leading-tight ${
                                  active
                                    ? 'text-[#424248] dark:text-[#C8C8D0]'
                                    : 'text-[#5A5A60] dark:text-[#A1A1AA]'
                                }`}
                              >
                                {item.sublabel}
                              </p>
                            ) : null}
                          </div>

                          {/* Inline Track Row Actions (visible on hover, selection, or open popover) */}
                          {item.track && (
                            <div
                              className={`flex shrink-0 items-center gap-0.5 transition-opacity duration-150 ${
                                active || rowHasOpenPopover
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                              }`}
                            >
                              <button
                                type="button"
                                title="Add to Queue (Shift+Enter)"
                                aria-label={`Add ${item.label} to queue`}
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  e.preventDefault();
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void playTrack(item.track!, 'end');
                                }}
                                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[#4B4B52] transition-colors hover:bg-black/[0.08] hover:text-[#111111] focus-visible:ring-1 focus-visible:ring-black/30 focus-visible:outline-none dark:text-[#B4B4BC] dark:hover:bg-white/[0.14] dark:hover:text-white dark:focus-visible:ring-white/35"
                              >
                                <ListEnd size={14} />
                              </button>

                              <button
                                type="button"
                                title="Play Next (Alt+Enter)"
                                aria-label={`Play ${item.label} next`}
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  e.preventDefault();
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void playTrack(item.track!, 'next');
                                }}
                                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[#4B4B52] transition-colors hover:bg-black/[0.08] hover:text-[#111111] focus-visible:ring-1 focus-visible:ring-black/30 focus-visible:outline-none dark:text-[#B4B4BC] dark:hover:bg-white/[0.14] dark:hover:text-white dark:focus-visible:ring-white/35"
                              >
                                <ListPlus size={14} />
                              </button>

                              <button
                                type="button"
                                data-playlist-trigger-id={item.track.identifier}
                                title="Add to Playlist"
                                aria-label={`Add ${item.label} to playlist`}
                                aria-haspopup="menu"
                                aria-expanded={isPlaylistPickerOpenForRow}
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  closeTrackContextMenu();
                                  if (isPlaylistPickerOpenForRow) {
                                    setPlaylistPicker(null);
                                    return;
                                  }
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setSelectedIndex(idx);
                                  setPlaylistPicker({
                                    track: item.track!,
                                    x: Math.round(rect.right),
                                    y: Math.round(rect.bottom + 6),
                                  });
                                }}
                                className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-colors focus-visible:ring-1 focus-visible:ring-black/30 focus-visible:outline-none dark:focus-visible:ring-white/35 ${
                                  isPlaylistPickerOpenForRow
                                    ? 'bg-black/[0.1] text-[#111111] dark:bg-white/[0.18] dark:text-white'
                                    : 'text-[#4B4B52] hover:bg-black/[0.08] hover:text-[#111111] dark:text-[#B4B4BC] dark:hover:bg-white/[0.14] dark:hover:text-white'
                                }`}
                              >
                                <ListMusic size={14} />
                              </button>

                              <button
                                type="button"
                                title={`Go to ${item.cleanArtist ?? 'Artist'}`}
                                aria-label={`Go to artist ${item.cleanArtist ?? ''}`}
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (item.cleanArtist) {
                                    navigateToArtist(item.cleanArtist);
                                  }
                                }}
                                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[#4B4B52] transition-colors hover:bg-black/[0.08] hover:text-[#111111] focus-visible:ring-1 focus-visible:ring-black/30 focus-visible:outline-none dark:text-[#B4B4BC] dark:hover:bg-white/[0.14] dark:hover:text-white dark:focus-visible:ring-white/35"
                              >
                                <UserRound size={14} />
                              </button>

                              <button
                                type="button"
                                data-context-menu-trigger-id={item.track.identifier}
                                title="More options (Right-click)"
                                aria-label={`More options for ${item.label}`}
                                aria-haspopup="menu"
                                aria-expanded={isContextMenuOpenForRow}
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPlaylistPicker(null);
                                  if (isContextMenuOpenForRow) {
                                    closeTrackContextMenu();
                                    return;
                                  }
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setSelectedIndex(idx);
                                  openTrackContextMenu(
                                    item.track!,
                                    Math.round(rect.right),
                                    Math.round(rect.bottom + 6),
                                    { allowDismissFromHome: false },
                                  );
                                }}
                                className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-colors focus-visible:ring-1 focus-visible:ring-black/30 focus-visible:outline-none dark:focus-visible:ring-white/35 ${
                                  isContextMenuOpenForRow
                                    ? 'bg-black/[0.1] text-[#111111] dark:bg-white/[0.18] dark:text-white'
                                    : 'text-[#4B4B52] hover:bg-black/[0.08] hover:text-[#111111] dark:text-[#B4B4BC] dark:hover:bg-white/[0.14] dark:hover:text-white'
                                }`}
                              >
                                <MoreHorizontal size={14} />
                              </button>
                            </div>
                          )}
                        </div>
                      </React.Fragment>
                    );
                  })
                )}
              </div>

              {/* Footer hints */}
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-black/[0.07] px-4 py-2 text-[11px] text-[#5A5A60] dark:border-white/[0.09] dark:text-[#A1A1AA]">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="inline-flex items-center gap-1">
                    <kbd className="rounded bg-black/[0.06] px-1.5 py-[1px] text-[10px] font-semibold text-[#3A3A40] dark:bg-white/[0.1] dark:text-[#D4D4DC]">
                      Enter
                    </kbd>
                    <span>Play</span>
                  </span>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className="rounded bg-black/[0.06] px-1.5 py-[1px] text-[10px] font-semibold text-[#3A3A40] dark:bg-white/[0.1] dark:text-[#D4D4DC]">
                      Shift+Enter
                    </kbd>
                    <span>Queue</span>
                  </span>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className="rounded bg-black/[0.06] px-1.5 py-[1px] text-[10px] font-semibold text-[#3A3A40] dark:bg-white/[0.1] dark:text-[#D4D4DC]">
                      Alt+Enter
                    </kbd>
                    <span>Play next</span>
                  </span>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className="rounded bg-black/[0.06] px-1.5 py-[1px] text-[10px] font-semibold text-[#3A3A40] dark:bg-white/[0.1] dark:text-[#D4D4DC]">
                      Right-click
                    </kbd>
                    <span>More</span>
                  </span>
                </div>
                <kbd className="shrink-0 rounded bg-black/[0.06] px-1.5 py-[1px] text-[10px] font-semibold text-[#3A3A40] dark:bg-white/[0.1] dark:text-[#D4D4DC]">
                  Ctrl+K
                </kbd>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Portal Anchored Playlist Picker for inline Add to Playlist button */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && playlistPicker && (
              <motion.div
                ref={playlistPickerRef}
                role="menu"
                aria-label="Add to Playlist"
                initial={morph.initial}
                animate={morph.animate}
                exit={morph.exit}
                transition={morph.transition}
                onContextMenu={(e) => e.preventDefault()}
                style={{
                  position: 'fixed',
                  left: pickerPos.left,
                  top: pickerPos.top,
                  transformOrigin: `${pickerPos.originX} ${pickerPos.originY}`,
                }}
                className="rz-panel rz-popover z-[120] w-[228px] select-none overflow-hidden rounded-2xl p-1.5 text-[12.5px] text-[#111111] shadow-[0_18px_48px_-12px_rgba(0,0,0,0.28)] dark:text-[#F5F5F7] dark:shadow-[0_22px_56px_-12px_rgba(0,0,0,0.72)]"
              >
                <div className="mb-1 border-b border-black/[0.07] px-2.5 py-1.5 dark:border-white/[0.09]">
                  <p className="text-[10.5px] font-semibold uppercase tracking-wider text-[#5A5A60] dark:text-[#A1A1AA]">
                    Add to Playlist
                  </p>
                  <p className="truncate text-[11.5px] font-medium text-[#111111] dark:text-[#F5F5F7]">
                    {sanitizeTrackTitle(playlistPicker.track.title, playlistPicker.track.author)}
                  </p>
                </div>

                {creatingPlaylist ? (
                  <form
                    onSubmit={(e) => void handleCreatePlaylistAndAdd(e)}
                    className="flex items-center gap-1.5 p-1"
                  >
                    <input
                      ref={newPlaylistInputRef}
                      type="text"
                      value={newPlaylistName}
                      onChange={(e) => setNewPlaylistName(e.target.value)}
                      placeholder="Playlist name…"
                      maxLength={60}
                      className="min-w-0 flex-1 rounded-lg border border-black/[0.12] bg-black/[0.04] px-2 py-1 text-[12px] text-[#111111] outline-none placeholder:text-[#5A5A60] focus:border-black/30 dark:border-white/[0.14] dark:bg-white/[0.07] dark:text-[#F5F5F7] dark:placeholder:text-[#A1A1AA] dark:focus:border-white/30"
                    />
                    <button
                      type="submit"
                      disabled={!newPlaylistName.trim() || submittingPlaylist}
                      className="rounded-lg bg-[#111111] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
                    >
                      Add
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setCreatingPlaylist(true)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left font-semibold text-[#111111] transition-colors hover:bg-black/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.11]"
                  >
                    <Plus size={13} />
                    <span>New Playlist</span>
                  </button>
                )}

                <div className="my-1 h-px bg-black/[0.07] dark:bg-white/[0.09]" />

                {playlists.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11.5px] text-[#5A5A60] dark:text-[#A1A1AA]">
                    No playlists yet — create one above.
                  </p>
                ) : (
                  <div className="rz-scroll max-h-48 overflow-y-auto overflow-x-hidden overscroll-contain">
                    {playlists.map((pl) => (
                      <button
                        key={pl.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          void addTrackToPlaylist(pl.id, playlistPicker.track);
                          setPlaylistPicker(null);
                        }}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[#111111] transition-colors hover:bg-black/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.11]"
                      >
                        <span className="truncate font-medium">
                          {stripEmojis(pl.name) || pl.name}
                        </span>
                        <span className="shrink-0 tabular-nums text-[11px] text-[#5A5A60] dark:text-[#A1A1AA]">
                          {pl.trackCount}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
};
