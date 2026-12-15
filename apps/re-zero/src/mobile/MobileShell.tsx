import React from 'react';
import { motion } from 'framer-motion';
import {
  ChevronLeft,
  ListMusic,
  Loader2,
  Pause,
  Play,
  Search,
  SkipForward,
} from 'lucide-react';
import {
  sanitizeArtistName,
  sanitizeTrackTitle,
} from '@kaijin-re-zero/shared';
import { AmbientMesh } from '@/components/AmbientMesh';
import { ArtworkImage } from '@/components/ArtworkImage';
import { CommandPalette } from '@/components/CommandPalette';
import { BrandMark } from '@/components/BrandMark';
import { ExpandedNowPlaying } from '@/components/ExpandedNowPlaying';
import { LiquidMorphView } from '@/components/LiquidMorph';
import { QueueDrawer } from '@/components/QueueDrawer';
import {
  SolidHomeIcon,
  SolidLibraryIcon,
  SolidSearchIcon,
  SolidSettingsIcon,
} from '@/components/SolidIcons';
import { ThemeBackdropLayer } from '@/components/ThemeBackdropLayer';
import { ToastContainer } from '@/components/ToastContainer';
import { TrackContextMenu } from '@/components/TrackContextMenu';
import { useConnectionStore } from '@/store/useConnectionStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { isGlassTheme, useUiStore, type NavRoute } from '@/store/useUiStore';
import { ArtistView } from '@/views/ArtistView';
import { HomeView } from '@/views/HomeView';
import { LibraryView } from '@/views/LibraryView';
import { SearchView } from '@/views/SearchView';
import { SettingsView } from '@/views/SettingsView';

interface MobileShellProps {
  routeKey: string;
}

const TAB_ROUTES: Array<{
  id: 'home' | 'search' | 'library' | 'settings';
  label: string;
  icon: React.ReactNode;
  route: NavRoute;
}> = [
  { id: 'home', label: 'Home', icon: <SolidHomeIcon size={19} />, route: { view: 'home' } },
  { id: 'search', label: 'Search', icon: <SolidSearchIcon size={19} />, route: { view: 'search' } },
  {
    id: 'library',
    label: 'Library',
    icon: <SolidLibraryIcon size={19} />,
    route: { view: 'library', tab: 'liked', playlistId: null },
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: <SolidSettingsIcon size={19} />,
    route: { view: 'settings' },
  },
];

const MobileTopBar: React.FC<{ activeView: string; title: string }> = ({
  activeView,
  title,
}) => {
  const historyIndex = useUiStore((s) => s.historyIndex);
  const goBack = useUiStore((s) => s.goBack);
  const pushRoute = useUiStore((s) => s.pushRoute);
  const toggleCommandPalette = useUiStore((s) => s.toggleCommandPalette);
  const connectionStatus = useConnectionStore((s) => s.status);
  const engineStatus = useConnectionStore((s) => s.audioEngineStatus);
  const canGoBack = historyIndex > 0;

  const online = connectionStatus === 'connected';
  const statusLabel =
    connectionStatus === 'connected'
      ? 'Online'
      : connectionStatus === 'connecting'
        ? 'Connecting'
        : connectionStatus === 'unauthorized'
          ? 'Auth needed'
          : 'Offline';
  const dotClass =
    connectionStatus === 'connected'
      ? engineStatus?.state === 'ready'
        ? 'bg-emerald-500'
        : 'bg-amber-400'
      : connectionStatus === 'connecting'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-500';

  return (
    <header className="relative z-20 flex shrink-0 items-center justify-between gap-2 px-3 pb-2 pt-[calc(env(safe-area-inset-top,0px)+10px)]">
      <div className="flex min-w-0 items-center gap-1.5">
        {canGoBack && (
          <button
            type="button"
            onClick={goBack}
            aria-label="Go back"
            className="rz-pill flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#111111] dark:text-[#F5F5F7]"
          >
            <ChevronLeft size={18} />
          </button>
        )}
        {activeView === 'home' ? (
          <div className="flex items-center gap-2 pl-1">
            <BrandMark size={26} />
            <span className="text-[17px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
              SpotiMobai
            </span>
          </div>
        ) : (
          <h1 className="truncate px-1 text-[17px] font-bold tracking-tight text-[#111111] dark:text-[#F5F5F7]">
            {title}
          </h1>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={toggleCommandPalette}
          aria-label="Quick Jump"
          title="Quick Jump"
          className="rz-pill flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#111111] dark:text-[#F5F5F7]"
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          onClick={() => pushRoute({ view: 'settings', section: 'sources' })}
          aria-label={`Engine status: ${statusLabel}`}
          className="rz-pill flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
          <span>{online ? (engineStatus?.state === 'ready' ? 'Ready' : statusLabel) : statusLabel}</span>
        </button>
      </div>
    </header>
  );
};

const MobileMiniPlayer: React.FC = () => {
  const player = usePlayerStore((s) => s.player);
  const displayPositionMs = usePlayerStore((s) => s.displayPositionMs);
  const togglePlayback = usePlayerStore((s) => s.togglePlayback);
  const skipTrack = usePlayerStore((s) => s.skipTrack);
  const queueOpen = useUiStore((s) => s.queueDrawerOpen);
  const setQueueOpen = useUiStore((s) => s.setQueueDrawerOpen);
  const setExpandedOpen = useUiStore((s) => s.setExpandedNowPlayingOpen);

  const track = player.currentTrack;
  if (!track) return null;

  const title = sanitizeTrackTitle(track.title, track.author);
  const artist = sanitizeArtistName(track.author);
  const durationMs = player.durationMs || track.durationMs || 0;
  const isBuffering = player.status === 'loading' || player.status === 'buffering' || Boolean(player.buffering);
  const isPlaying =
    player.status === 'playing' || (player.playing && !player.paused && player.status !== 'error');
  const progressRatio =
    durationMs > 0 && !track.isStream
      ? Math.max(0, Math.min(1, displayPositionMs / durationMs))
      : 0;

  return (
    <div className="relative z-20 shrink-0 px-2 pb-1.5">
      <div className="rz-panel relative flex h-[62px] items-center gap-2 overflow-hidden rounded-[20px] pl-2.5 pr-2">
        {/* Slim progress line */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[2.5px] bg-black/[0.05] dark:bg-white/[0.08]">
          <div
            className="h-full origin-left bg-[#111111] transition-transform duration-200 ease-linear dark:bg-[#F5F5F7]"
            style={{ transform: `scaleX(${track.isStream ? 1 : progressRatio})`, width: '100%' }}
          />
        </div>

        <button
          type="button"
          onClick={() => setExpandedOpen(true)}
          aria-label="Open now playing"
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus:outline-none"
        >
          <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl shadow-xs">
            <ArtworkImage
              src={track.artworkUrl}
              fallbackVideoId={track.identifier}
              eager
              alt={title || 'Now playing'}
              className="h-full w-full"
              iconSize={20}
            />
            {isBuffering && (
              <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white">
                <Loader2 size={17} className="animate-spin" />
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1 pr-1">
            <p className="truncate text-[13px] font-semibold leading-tight text-[#111111] dark:text-[#F5F5F7]">
              {title}
            </p>
            <p className="mt-0.5 truncate text-[11.5px] text-[#6E6E73] dark:text-[#98989F]">
              {isBuffering ? 'Buffering…' : artist}
            </p>
          </div>
        </button>

        <motion.button
          whileTap={{ scale: 0.9 }}
          type="button"
          onClick={() => void togglePlayback()}
          aria-label={isBuffering ? 'Buffering' : isPlaying ? 'Pause' : 'Play'}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#111111] text-white shadow-sm dark:bg-[#F5F5F7] dark:text-[#111111]"
        >
          {isBuffering ? (
            <Loader2 size={18} className="animate-spin" />
          ) : isPlaying ? (
            <Pause size={18} fill="currentColor" />
          ) : (
            <Play size={18} fill="currentColor" className="translate-x-[1px]" />
          )}
        </motion.button>

        <button
          type="button"
          onClick={() => void skipTrack()}
          aria-label="Next track"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#111111] active:bg-black/[0.06] dark:text-[#F5F5F7] dark:active:bg-white/[0.1]"
        >
          <SkipForward size={18} fill="currentColor" />
        </button>

        <button
          type="button"
          onClick={() => setQueueOpen(!queueOpen)}
          aria-label="Queue"
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
            queueOpen
              ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
              : 'text-[#6E6E73] active:bg-black/[0.06] dark:text-[#98989F] dark:active:bg-white/[0.1]'
          }`}
        >
          <ListMusic size={17} />
        </button>
      </div>
    </div>
  );
};

const MobileTabBar: React.FC<{ activeView: string }> = ({ activeView }) => {
  const pushRoute = useUiStore((s) => s.pushRoute);
  return (
    <nav
      aria-label="Main navigation"
      className="relative z-20 shrink-0 px-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-0.5"
    >
      <div className="rz-panel flex items-center justify-around gap-1 rounded-[22px] p-1.5">
        {TAB_ROUTES.map((tab) => {
          const active = activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => pushRoute(tab.route)}
              aria-label={tab.label}
              aria-current={active ? 'page' : undefined}
              className={`relative flex flex-1 flex-col items-center justify-center gap-0.5 rounded-[16px] py-1.5 text-[10px] font-semibold transition-colors ${
                active
                  ? 'text-white dark:text-[#111111]'
                  : 'text-[#6E6E73] active:bg-black/[0.04] dark:text-[#98989F] dark:active:bg-white/[0.06]'
              }`}
            >
              {active && (
                <motion.span
                  layoutId="rz-mobile-nav-active-pill"
                  transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                  className="absolute inset-0 rounded-[16px] bg-[#111111] shadow-sm dark:bg-[#F5F5F7]"
                />
              )}
              <span className="relative z-10 flex items-center justify-center">{tab.icon}</span>
              <span className="relative z-10 leading-none">{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};

export const MobileShell: React.FC<MobileShellProps> = ({ routeKey }) => {
  const history = useUiStore((s) => s.history);
  const historyIndex = useUiStore((s) => s.historyIndex);
  const theme = useUiStore((s) => s.theme);
  const queueOpen = useUiStore((s) => s.queueDrawerOpen);
  const setQueueOpen = useUiStore((s) => s.setQueueDrawerOpen);
  const canGoBack = useUiStore((s) => s.canGoBack);
  const goBack = useUiStore((s) => s.goBack);

  const currentRoute = history[historyIndex] ?? { view: 'home' as const };
  const activeView =
    currentRoute.view === 'artist' ? 'artist' : currentRoute.view === 'search' ? 'search' : currentRoute.view === 'library' ? 'library' : currentRoute.view === 'settings' ? 'settings' : 'home';
  const title =
    currentRoute.view === 'search'
      ? 'Search'
      : currentRoute.view === 'library'
        ? 'Library'
        : currentRoute.view === 'settings'
          ? 'Settings'
          : currentRoute.view === 'artist'
            ? sanitizeArtistName(currentRoute.artistName)
            : 'Home';

  const glass = isGlassTheme(theme);

  const renderActiveView = () => {
    switch (currentRoute.view) {
      case 'search':
        return <SearchView initialQuery={currentRoute.initialQuery} />;
      case 'library':
        return (
          <LibraryView
            initialTab={currentRoute.tab}
            initialPlaylistId={currentRoute.playlistId}
          />
        );
      case 'artist':
        return <ArtistView artistName={currentRoute.artistName} />;
      case 'settings':
        return <SettingsView initialSection={currentRoute.section} />;
      case 'home':
      default:
        return <HomeView />;
    }
  };

  // Close the queue sheet when navigating away with the hardware/browser back gesture
  React.useEffect(() => {
    if (!queueOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQueueOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [queueOpen, setQueueOpen]);

  // Keep canGoBack/goBack referenced; back chevron in the top bar uses the store directly.
  void canGoBack;
  void goBack;

  return (
    <div
      className={`rz-mobile-root relative flex h-[100dvh] w-full flex-col overflow-hidden text-[#111111] dark:text-[#F5F5F7] ${
        glass ? 'rz-outer-glass' : 'bg-[#EAEAEA] dark:bg-[#101012]'
      }`}
    >
      <ThemeBackdropLayer />
      <AmbientMesh />

      <MobileTopBar activeView={activeView} title={title} />

      <main className="rz-panel rz-mobile-main relative z-10 mx-2 mb-1.5 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px]">
        <LiquidMorphView
          morphKey={routeKey}
          intensity="subtle"
          className="h-full w-full min-h-0 flex-1"
        >
          {renderActiveView()}
        </LiquidMorphView>
      </main>

      <MobileMiniPlayer />
      <MobileTabBar activeView={activeView} />

      <ExpandedNowPlaying />

      {queueOpen && (
        <div className="rz-queue-overlay fixed inset-0 z-[80] flex justify-end">
          <div
            className="absolute inset-0 bg-black/45"
            onClick={() => setQueueOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full w-full justify-end p-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-[calc(env(safe-area-inset-top,0px)+8px)]">
            <QueueDrawer />
          </div>
        </div>
      )}

      <ToastContainer />
      <TrackContextMenu />
      <CommandPalette />
    </div>
  );
};
