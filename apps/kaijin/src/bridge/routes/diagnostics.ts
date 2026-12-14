import type { FastifyInstance } from 'fastify';
import { ClientDiagnosticEventSchema } from '@kaijin-re-zero/shared';
import type { DiagnosticsService } from '../../services/diagnosticsService.js';
import { createLogger } from '../../utils/logger.js';

const clientAudioLog = createLogger('client:audio-pipeline');

export function registerDiagnosticsRoutes(
  app: FastifyInstance,
  deps: { diagnosticsService: DiagnosticsService },
): void {
  app.get('/api/diagnostics', async () => {
    return deps.diagnosticsService.getSnapshot();
  });

  app.post('/api/diagnostics/client-event', async (req) => {
    const event = ClientDiagnosticEventSchema.parse(req.body ?? {});
    const meta: Record<string, unknown> = {
      stage: event.stage,
      ...(event.playbackSessionId !== undefined ? { playbackSessionId: event.playbackSessionId } : {}),
      ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
      ...(event.mediaErrorCode !== undefined ? { mediaErrorCode: event.mediaErrorCode } : {}),
      ...(event.codec !== undefined ? { codec: event.codec } : {}),
      ...(event.sampleRate !== undefined ? { sampleRate: event.sampleRate } : {}),
      ...(event.positionMs !== undefined ? { positionMs: event.positionMs } : {}),
      ...(event.bufferedRanges !== undefined ? { bufferedRanges: event.bufferedRanges } : {}),
      ...(event.trackId !== undefined ? { trackId: event.trackId } : {}),
      ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
    };

    clientAudioLog[event.level](`[${event.stage}] ${event.message}`, meta);
    return { ok: true };
  });
}
