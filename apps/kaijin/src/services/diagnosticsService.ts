import type { DiagnosticsSnapshot } from '@kaijin-re-zero/shared';
import type { PlayerController } from '../audio/playerController.js';
import type { CacheRepository } from '../db/repositories/cacheRepo.js';
import { getRecentLogs } from '../utils/logger.js';

export class DiagnosticsService {
  constructor(
    private readonly controller: PlayerController,
    private readonly cacheRepo: CacheRepository,
  ) {}

  getSnapshot(): DiagnosticsSnapshot {
    const state = this.controller.getPlayerState();
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    return {
      uptimeSec: Math.max(0, Math.floor(process.uptime())),
      audioEngine: this.controller.getAudioEngineStatus(),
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
