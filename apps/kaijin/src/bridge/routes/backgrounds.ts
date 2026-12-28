import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { badRequest, notFound } from '../../utils/errors.js';

const VALID_BG_NAME =
  /^(?:(?:bg-[a-f0-9]{8,40}|lib-[a-z0-9._-]+)\.(?:png|jpg|jpeg|webp|gif|mp4|m4v|webm)|library\.json)$/i;

function guessBgMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

export function registerBackgroundRoutes(
  app: FastifyInstance,
  deps: { backgroundsDir: string },
): void {
  app.get<{ Params: { fileName: string } }>('/api/bg/live/:fileName', async (req, reply) => {
    const raw = (req.params?.fileName ?? '').trim();
    const safeName = path.basename(raw);
    if (!safeName || safeName !== raw || safeName.includes('..') || !VALID_BG_NAME.test(safeName)) {
      throw badRequest('Invalid background file name.', 'INVALID_BG_NAME');
    }

    const fullPath = path.join(deps.backgroundsDir, safeName);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(fullPath);
      if (!stat.isFile()) {
        throw notFound('Background file not found.', 'NOT_FOUND');
      }
    } catch {
      throw notFound('Background file not found.', 'NOT_FOUND');
    }

    const total = stat.size;
    const contentType = guessBgMime(safeName);
    const cacheControl = safeName.endsWith('.json')
      ? 'no-cache'
      : 'public, max-age=31536000, immutable';

    reply.header('Content-Type', contentType);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Cache-Control', cacheControl);

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match || total === 0) {
        reply.code(416).header('Content-Range', `bytes */${total}`).send();
        return reply;
      }
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        reply.code(416).header('Content-Range', `bytes */${total}`).send();
        return reply;
      }
      reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${total}`)
        .header('Content-Length', String(end - start + 1));
      return reply.send(fs.createReadStream(fullPath, { start, end }));
    }

    reply.code(200).header('Content-Length', String(total));
    return reply.send(fs.createReadStream(fullPath));
  });
}
