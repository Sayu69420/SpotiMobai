import type { FastifyInstance } from 'fastify';
import {
  SpotifyCredentialsRequestSchema,
  type AudioEngineStatus,
  type SpotifyCredentialsResponse,
  type YtDlpCheckUpdateResponse,
  type YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import type { AudioSourceService } from '../../audio/audioSourceService.js';
import type { PlayerController } from '../../audio/playerController.js';
import { parseOrThrow } from '../auth.js';

export function registerSourcesRoutes(
  app: FastifyInstance,
  deps: {
    audioSourceService: AudioSourceService;
    controller?: PlayerController;
  },
): void {
  app.get('/api/sources/status', async (): Promise<AudioEngineStatus> => {
    return deps.audioSourceService.getStatus();
  });

  app.post('/api/sources/ytdlp/check', async (): Promise<YtDlpCheckUpdateResponse> => {
    return deps.audioSourceService.checkYtDlpUpdate();
  });

  app.post('/api/sources/ytdlp/update', async (): Promise<YtDlpUpdateResponse> => {
    const result = await deps.audioSourceService.updateYtDlp();
    if (deps.controller) {
      deps.controller.emit('settingsUpdate', deps.controller.getSettings());
    }
    return result;
  });

  app.get('/api/sources/spotify', async (): Promise<SpotifyCredentialsResponse> => {
    return deps.audioSourceService.getSpotifyStatus();
  });

  app.post('/api/sources/spotify', async (req): Promise<SpotifyCredentialsResponse> => {
    const body = parseOrThrow(SpotifyCredentialsRequestSchema, req.body ?? {});
    const result = deps.audioSourceService.updateSpotifyCredentials({
      clientId: body.clientId,
      clientSecret: body.clientSecret,
      clear: body.clear,
    });
    if (deps.controller) {
      deps.controller.emit('settingsUpdate', deps.controller.getSettings());
    }
    return result;
  });

  app.delete('/api/sources/spotify', async (): Promise<SpotifyCredentialsResponse> => {
    const result = deps.audioSourceService.updateSpotifyCredentials({ clear: true });
    if (deps.controller) {
      deps.controller.emit('settingsUpdate', deps.controller.getSettings());
    }
    return result;
  });
}
