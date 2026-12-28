import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  sanitizeArtistName,
  sanitizeTrackTitle,
  stripEmojis,
} from '@kaijin-re-zero/shared';
import {
  ChevronRight,
  Copy,
  Download,
  EyeOff,
  Heart,
  ListEnd,
  ListMusic,
  ListPlus,
  Loader2,
  Plus,
  Trash2,
  UserRound,
} from 'lucide-react';
import { useLiquidMorph } from '@/components/LiquidMorph';
import {
  computeContextMenuPosition,
  computeSubmenuSide,
} from '@/lib/contextMenuPosition';
import { isMobileRuntime } from '@/mobile/mode';
import {
  findOfflineEntry,
  isTrackDownloading,
  useLibraryStore,
} from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';

const MENU_EST_WIDTH = 236;
const MENU_EST_HEIGHT = 286;
const SUBMENU_WIDTH = 216;

interface MenuActionItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  hasSubmenu?: boolean;
  danger?: boolean;
  run?: () => void;
}

export const TrackContextMenu: React.FC = () => {
  const menu = useUiStore((s) => s.contextMenu);
  const closeMenu = useUiStore((s) => s.closeTrackContextMenu);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const pushToast = useUiStore((s) => s.pushToast);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const favoriteIds = useLibraryStore((s) => s.favoriteIds);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const offlineById = useLibraryStore((s) => s.offlineById);
  const downloadingIds = useLibraryStore((s) => s.downloadingIds);
  const downloadTrack = useLibraryStore((s) => s.downloadTrack);
  const removeOfflineTrack = useLibraryStore((s) => s.removeOfflineTrack);
  const playlists = useLibraryStore((s) => s.playlists);
  const addTrackToPlaylist = useLibraryStore((s) => s.addTrackToPlaylist);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);
  const dismissTrack = useLibraryStore((s) => s.dismissTrack);

  const morph = useLiquidMorph({ intensity: 'subtle', duration: 0.16 });
  const menuRef = useRef<HTMLDivElement | null>(null);
  const newPlaylistInputRef = useRef<HTMLInputElement | null>(null);

  const [measuredSize, setMeasuredSize] = useState({ w: MENU_EST_WIDTH, h: MENU_EST_HEIGHT });
  const [activeIndex, setActiveIndex] = useState(0);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [submittingPlaylist, setSubmittingPlaylist] = useState(false);

  const track = menu?.track ?? null;
  const isFavorited = Boolean(track && favoriteIds[track.identifier]);
  const isDownloaded = Boolean(track && findOfflineEntry(offlineById, track));
  const isDownloading = Boolean(track && isTrackDownloading(downloadingIds, track));

  useEffect(() => {
    if (!menu) return;
    setActiveIndex(0);
    setSubmenuOpen(false);
    setCreatingPlaylist(false);
    setNewPlaylistName('');
    setSubmittingPlaylist(false);
  }, [menu]);

  useEffect(() => {
    if (!creatingPlaylist) return;
    const timer = window.setTimeout(() => newPlaylistInputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [creatingPlaylist]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setMeasuredSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
    }
  }, [menu]);

  const items = useMemo<MenuActionItem[]>(() => {
    if (!track) return [];
    const cleanArtist = sanitizeArtistName(track.author);
    const cleanTitle = sanitizeTrackTitle(track.title, track.author);
    const list: MenuActionItem[] = [
      {
        id: 'play-next',
        label: 'Play Next',
        icon: <ListPlus size={14} />,
        run: () => {
          void playTrack(track, 'next');
          closeMenu();
        },
      },
      {
        id: 'add-queue',
        label: 'Add to Queue',
        icon: <ListEnd size={14} />,
        run: () => {
          void playTrack(track, 'end');
          closeMenu();
        },
      },
      {
        id: 'add-playlist',
        label: 'Add to Playlist',
        icon: <ListMusic size={14} />,
        hasSubmenu: true,
      },
      {
        id: 'like',
        label: isFavorited ? 'Unlike' : 'Like',
        icon: (
          <Heart
            size={14}
            fill={isFavorited ? 'currentColor' : 'none'}
            className={isFavorited ? 'text-rose-500' : ''}
          />
        ),
        run: () => {
          void toggleFavorite(track);
          closeMenu();
        },
      },
      ...(isMobileRuntime() && track.source !== 'local' && !track.isStream
        ? [
            {
              id: 'offline-download',
              label: isDownloading
                ? 'Downloading for Offline…'
                : isDownloaded
                  ? 'Remove Offline Download'
                  : 'Download for Offline',
              icon: isDownloading ? (
                <Loader2 size={14} className="animate-spin text-emerald-500" />
              ) : isDownloaded ? (
                <Trash2 size={14} />
              ) : (
                <Download size={14} />
              ),
              danger: isDownloaded,
              run: () => {
                if (isDownloading) return;
                if (isDownloaded) {
                  void removeOfflineTrack(track);
                } else {
                  void downloadTrack(track);
                }
                closeMenu();
              },
            } satisfies MenuActionItem,
          ]
        : []),
      {
        id: 'go-artist',
        label: 'Go to Artist',
        icon: <UserRound size={14} />,
        run: () => {
          setCommandPaletteOpen(false);
          pushRoute({ view: 'artist', artistName: cleanArtist });
          closeMenu();
        },
      },
    ];

    if (menu?.allowDismissFromHome !== false) {
      list.push({
        id: 'dismiss',
        label: 'Remove from Homepage',
        icon: <EyeOff size={14} />,
        danger: true,
        run: () => {
          void dismissTrack(track);
          closeMenu();
        },
      });
    }

    list.push({
      id: 'copy-link',
      label: track.uri ? 'Copy Link' : 'Copy Track Name',
      icon: <Copy size={14} />,
      run: () => {
        const text = track.uri || `${cleanTitle} — ${cleanArtist}`;
        void navigator.clipboard
          ?.writeText(text)
          .then(() =>
            pushToast('success', track.uri ? 'Link copied to clipboard' : 'Track name copied'),
          )
          .catch(() => pushToast('error', 'Could not copy to clipboard'));
        closeMenu();
      },
    });

    return list;
  }, [
    track,
    isFavorited,
    isDownloaded,
    isDownloading,
    menu?.allowDismissFromHome,
    playTrack,
    closeMenu,
    toggleFavorite,
    downloadTrack,
    removeOfflineTrack,
    setCommandPaletteOpen,
    pushRoute,
    dismissTrack,
    pushToast,
  ]);

  // Global outside-click, Escape, keyboard nav, scroll, and blur cleanup
  useEffect(() => {
    if (!menu) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        const target = e.target instanceof Element ? e.target : null;
        const trigger = target?.closest('[data-context-menu-trigger-id]');
        if (
          e.button === 0 &&
          trigger?.getAttribute('data-context-menu-trigger-id') === menu.track.identifier
        ) {
          // Let the same row's More trigger button toggle the menu closed on click.
          return;
        }
        if (
          e.button === 0 &&
          useUiStore.getState().commandPaletteOpen &&
          !target?.closest('[data-quick-jump-panel="true"]')
        ) {
          // Clicking the Quick Jump backdrop while the context menu is open should dismiss
          // ONLY the context menu, keeping Quick Jump open until a second backdrop click.
          e.stopPropagation();
        }
        closeMenu();
      }
    };
    const handleBlur = () => closeMenu();
    const handleScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      closeMenu();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (creatingPlaylist) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          setCreatingPlaylist(false);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeMenu();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setSubmenuOpen(false);
        setActiveIndex((idx) => (items.length > 0 ? (idx + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setSubmenuOpen(false);
        setActiveIndex((idx) => (items.length > 0 ? (idx - 1 + items.length) % items.length : 0));
      } else if (e.key === 'ArrowRight') {
        if (items[activeIndex]?.hasSubmenu) {
          e.preventDefault();
          e.stopPropagation();
          setSubmenuOpen(true);
        }
      } else if (e.key === 'ArrowLeft') {
        if (submenuOpen) {
          e.preventDefault();
          e.stopPropagation();
          setSubmenuOpen(false);
        }
      } else if (e.key === 'Enter' || e.key === ' ') {
        const current = items[activeIndex];
        if (!current) return;
        e.preventDefault();
        e.stopPropagation();
        if (current.hasSubmenu) {
          setSubmenuOpen((v) => !v);
        } else {
          current.run?.();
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
  }, [menu, items, activeIndex, submenuOpen, creatingPlaylist, closeMenu]);

  const handleCreateAndAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!track || submittingPlaylist) return;
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    setSubmittingPlaylist(true);
    try {
      const created = await createPlaylist(trimmed);
      if (created) {
        await addTrackToPlaylist(created.id, track);
      }
      closeMenu();
    } finally {
      setSubmittingPlaylist(false);
    }
  };

  if (typeof document === 'undefined') return null;

  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pos = menu
    ? computeContextMenuPosition(
        menu.x,
        menu.y,
        measuredSize.w,
        measuredSize.h,
        viewportW,
        viewportH,
        10,
      )
    : { left: 0, top: 0, originX: 'left' as const, originY: 'top' as const };
  const submenuSide = computeSubmenuSide(pos.left, measuredSize.w, SUBMENU_WIDTH, viewportW, 10);
  const submenuVerticalClass = pos.top + 250 > viewportH ? 'bottom-0' : 'top-0';

  return createPortal(
    <AnimatePresence>
      {menu && track && (
        <motion.div
          ref={menuRef}
          role="menu"
          aria-label="Track options"
          initial={morph.initial}
          animate={morph.animate}
          exit={morph.exit}
          transition={morph.transition}
          onContextMenu={(e) => e.preventDefault()}
          style={{
            position: 'fixed',
            left: pos.left,
            top: pos.top,
            transformOrigin: `${pos.originX} ${pos.originY}`,
          }}
          className="rz-panel rz-popover z-[120] w-[240px] select-none rounded-2xl p-1.5 text-[12.5px] text-[#111111] shadow-[0_18px_48px_-12px_rgba(0,0,0,0.28)] dark:text-[#F5F5F7] dark:shadow-[0_22px_56px_-12px_rgba(0,0,0,0.72)]"
        >
          {/* Compact Track Header */}
          <div className="mb-1 border-b border-black/[0.07] px-2.5 py-1.5 dark:border-white/[0.09]">
            <p className="truncate text-[12px] font-semibold leading-tight text-[#111111] dark:text-[#F5F5F7]">
              {sanitizeTrackTitle(track.title, track.author)}
            </p>
            <p className="truncate text-[11px] text-[#5A5A60] dark:text-[#A1A1AA]">
              {sanitizeArtistName(track.author)}
            </p>
          </div>

          <div className="flex flex-col gap-0.5">
            {items.map((item, idx) => {
              const isFocused = idx === activeIndex;
              return (
                <div
                  key={item.id}
                  className="relative"
                  onMouseEnter={() => {
                    setActiveIndex(idx);
                    if (item.hasSubmenu) {
                      setSubmenuOpen(true);
                    } else {
                      setSubmenuOpen(false);
                    }
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup={item.hasSubmenu ? 'menu' : undefined}
                    aria-expanded={item.hasSubmenu ? submenuOpen : undefined}
                    onClick={() => {
                      if (item.hasSubmenu) {
                        setSubmenuOpen((v) => !v);
                      } else {
                        item.run?.();
                      }
                    }}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left font-medium transition-colors ${
                      isFocused
                        ? item.danger
                          ? 'bg-rose-500/14 text-rose-600 dark:text-rose-400'
                          : 'bg-black/[0.075] text-[#111111] dark:bg-white/[0.11] dark:text-white'
                        : item.danger
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-[#111111] dark:text-[#F5F5F7]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <span className="shrink-0 opacity-85">{item.icon}</span>
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.hasSubmenu && (
                      <ChevronRight size={13} className="shrink-0 opacity-65" />
                    )}
                  </button>

                  {/* Nested Add to Playlist Submenu */}
                  {item.hasSubmenu && submenuOpen && (
                    <motion.div
                      role="menu"
                      aria-label="Playlists"
                      initial={morph.initial}
                      animate={morph.animate}
                      exit={morph.exit}
                      transition={morph.transition}
                      style={{ width: SUBMENU_WIDTH }}
                      className={`rz-panel rz-popover absolute z-[125] overflow-hidden rounded-2xl p-1.5 shadow-[0_18px_48px_-12px_rgba(0,0,0,0.28)] dark:shadow-[0_22px_56px_-12px_rgba(0,0,0,0.72)] ${submenuVerticalClass} ${
                        submenuSide === 'right' ? 'left-[calc(100%+6px)]' : 'right-[calc(100%+6px)]'
                      }`}
                    >
                      {creatingPlaylist ? (
                        <form
                          onSubmit={(e) => void handleCreateAndAdd(e)}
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
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left font-semibold text-[#111111] transition-colors hover:bg-black/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.11]"
                        >
                          <Plus size={13} />
                          <span>New Playlist</span>
                        </button>
                      )}

                      {playlists.length > 0 && (
                        <>
                          <div className="my-1 h-px bg-black/[0.07] dark:bg-white/[0.09]" />
                          <div className="rz-scroll max-h-48 overflow-y-auto overflow-x-hidden overscroll-contain">
                            {playlists.map((pl) => (
                              <button
                                key={pl.id}
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  void addTrackToPlaylist(pl.id, track);
                                  closeMenu();
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[#111111] transition-colors hover:bg-black/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.11]"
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
                        </>
                      )}
                    </motion.div>
                  )}
                </div>
              );
            })}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
};
