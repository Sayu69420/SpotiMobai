import type { DiagnosticsSnapshot } from '@kaijin-re-zero/shared';
import type { PlayerController } from '../audio/playerController.js';
import type { CacheRepository } from '../db/repositories/cacheRepo.js';
import { getRecentLogs } from '../utils/logger.js';

function bytesToMb(bytes: number | undefined): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

export class DiagnosticsService {
  constructor(
    private readonly controller: PlayerController,
    private readonly cacheRepo: CacheRepository,
  ) {}

  getSnapshot(): DiagnosticsSnapshot {
    const state = this.controller.getPlayerState();
    const llStats = this.controller.getLavalinkStats();
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    return {
      uptimeSec: Math.max(0, Math.floor(process.uptime())),
      lavalinkPingMs: this.controller.getLavalinkPingMs(),
      lavalinkConnected: this.controller.isLavalinkConnected(),
      lavalinkVersion: this.controller.getLavalinkVersion(),
      lavalinkMemoryUsedMb: bytesToMb(llStats?.memory.used),
      lavalinkMemoryAllocatedMb: bytesToMb(llStats?.memory.allocated),
      lavalinkMemoryReservableMb: bytesToMb(llStats?.memory.reservable),
      lavalinkCpuLoad:
        typeof llStats?.cpu.lavalinkLoad === 'number'
          ? Math.round(llStats.cpu.lavalinkLoad * 1000) / 1000
          : null,
      trackTitle: state.currentTrack?.title ?? null,
      streamCodec: state.streamCodec,
      streamBitrateKbps: state.streamBitrateKbps,
      stateVersion: state.stateVersion,
      memoryMb: rssMb,
      cacheStats: this.cacheRepo.stats(),
      recentLogs: getRecentLogs(300),
    };
  }
}
