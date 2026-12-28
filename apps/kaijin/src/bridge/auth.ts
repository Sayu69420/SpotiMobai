import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { badRequest, unauthorized } from '../utils/errors.js';

export function verifyToken(provided: string | undefined | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractRequestToken(
  req: FastifyRequest,
  allowQueryToken = false,
): string | null {
  const headerToken = req.headers['x-kaijin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }

  if (allowQueryToken) {
    const query = req.query as Record<string, unknown> | undefined;
    if (query && typeof query.token === 'string' && query.token.trim()) {
      return query.token.trim();
    }
  }

  return null;
}

export function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin || origin === 'null') return true;
  if (origin === 'app://re-zero') return true;
  if (origin.startsWith('file://')) return true;
  try {
    const parsed = new URL(origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function createAuthPreHandler(expectedToken: string) {
  return async function authPreHandler(
    req: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const rawUrl = req.url.split('?')[0];

    // Public health endpoint (reports authenticated boolean in body)
    if (req.method === 'GET' && rawUrl === '/api/health') {
      return;
    }

    // Allow CORS preflight
    if (req.method === 'OPTIONS') {
      return;
    }

    // Allow ?token= specifically for <img>/<audio>/<video> GET/HEAD streams and sendBeacon POST commits
    const allowQueryToken =
      ((req.method === 'GET' || req.method === 'HEAD') &&
        (rawUrl.startsWith('/api/local/artwork/') ||
          rawUrl === '/api/audio/stream' ||
          rawUrl.startsWith('/api/bg/live/'))) ||
      (req.method === 'POST' && (rawUrl === '/api/history/commit' || rawUrl === '/api/session'));

    const provided = extractRequestToken(req, allowQueryToken);
    if (!verifyToken(provided, expectedToken)) {
      throw unauthorized();
    }
  };
}

export function parseOrThrow<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest('Request validation failed', 'VALIDATION_ERROR', result.error.issues);
  }
  return result.data;
}
