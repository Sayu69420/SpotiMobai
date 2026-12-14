import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import {
  ClientSocketEventSchemas,
  type ClientToServerEvents,
  type RemoteStatus,
  type ServerToClientEvents,
} from '@kaijin-re-zero/shared';
import type { PlayerController } from '../audio/playerController.js';
import { createLogger, onLogEntry } from '../utils/logger.js';
import { isAllowedLocalOrigin, verifyToken } from './auth.js';

const log = createLogger('bridge:socket');
const DIAGNOSTICS_ROOM = 'diagnostics';

export class BridgeSocketHub {
  public readonly io: SocketIOServer<ClientToServerEvents, ServerToClientEvents>;
  private volumeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeLogStream: (() => void) | null = null;

  constructor(
    httpServer: HttpServer,
    expectedToken: string,
    private readonly controller: PlayerController,
  ) {
    this.io = new SocketIOServer<ClientToServerEvents, ServerToClientEvents>(httpServer, {
      cors: {
        origin(origin, callback) {
          if (isAllowedLocalOrigin(origin)) {
            callback(null, true);
          } else {
            callback(new Error('Origin not allowed by local CORS policy'));
          }
        },
        credentials: true,
      },
      transports: ['websocket', 'polling'],
      pingInterval: 10_000,
      pingTimeout: 20_000,
      perMessageDeflate: false,
    });

    this.io.use((socket, next) => {
      const authToken =
        typeof socket.handshake.auth?.token === 'string'
          ? socket.handshake.auth.token
          : typeof socket.handshake.headers['x-kaijin-token'] === 'string'
            ? socket.handshake.headers['x-kaijin-token']
            : null;

      if (!verifyToken(authToken, expectedToken)) {
        next(new Error('UNAUTHORIZED'));
        return;
      }
      next();
    });

    this.bindSocketConnections();
    this.bindControllerEvents();
    this.unsubscribeLogStream = onLogEntry((entry) => {
      const room = this.io.sockets.adapter.rooms.get(DIAGNOSTICS_ROOM);
      if (room && room.size > 0) {
        this.io.to(DIAGNOSTICS_ROOM).emit('diagnostics:log', entry);
      }
    });
  }

  emitRemoteStatus(status: RemoteStatus): void {
    this.io.emit('remote:status', status);
  }

  private bindSocketConnections(): void {
    this.io.on('connection', (socket) => {
      log.debug(`Desktop client connected (${socket.id})`);

      socket.emit('state:snapshot', this.controller.getSnapshot());

      socket.on('state:request', () => {
        socket.emit('state:snapshot', this.controller.getSnapshot());
      });

      socket.on('player:sync', (raw) => {
        const parsed = ClientSocketEventSchemas['player:sync'].safeParse(raw);
        if (!parsed.success) return;
        this.controller.syncLocalState(parsed.data.player, parsed.data.queue);
      });

      socket.on('player:seek', (raw) => {
        const parsed = ClientSocketEventSchemas['player:seek'].safeParse(raw);
        if (!parsed.success) return;
        this.controller.seek(parsed.data.positionMs);
      });

      socket.on('player:volume', (raw) => {
        const parsed = ClientSocketEventSchemas['player:volume'].safeParse(raw);
        if (!parsed.success) return;
        if (this.volumeDebounceTimer) {
          clearTimeout(this.volumeDebounceTimer);
        }
        this.volumeDebounceTimer = setTimeout(() => {
          this.volumeDebounceTimer = null;
          this.controller.setVolume(parsed.data.volume);
        }, 80);
        this.volumeDebounceTimer.unref();
      });

      socket.on('player:toggle', () => {
        this.controller.toggle();
      });

      socket.on('player:skip', () => {
        this.controller.skip();
      });

      socket.on('player:previous', () => {
        this.controller.previous();
      });

      socket.on('diagnostics:subscribe', () => {
        void socket.join(DIAGNOSTICS_ROOM);
      });

      socket.on('diagnostics:unsubscribe', () => {
        void socket.leave(DIAGNOSTICS_ROOM);
      });

      socket.on('disconnect', (reason) => {
        log.debug(`Desktop client disconnected (${socket.id}): ${reason}`);
      });
    });
  }

  private bindControllerEvents(): void {
    this.controller.on('playerUpdate', (state) => {
      this.io.emit('player:update', state);
    });

    this.controller.on('queueUpdate', (queue) => {
      this.io.emit('queue:update', queue);
    });

    this.controller.on('libraryUpdate', (payload) => {
      this.io.emit('library:update', payload);
    });

    this.controller.on('settingsUpdate', (settings) => {
      this.io.emit('settings:update', settings);
    });

    this.controller.on('toast', (payload) => {
      this.io.emit('toast:notify', payload);
    });

    this.controller.on('remoteCommand', (command) => {
      this.io.emit('remote:command', command);
    });
  }

  async close(): Promise<void> {
    if (this.unsubscribeLogStream) {
      this.unsubscribeLogStream();
      this.unsubscribeLogStream = null;
    }
    if (this.volumeDebounceTimer) {
      clearTimeout(this.volumeDebounceTimer);
      this.volumeDebounceTimer = null;
    }
    await new Promise<void>((resolve) => {
      this.io.close(() => resolve());
    });
    log.info('Socket.io hub closed');
  }
}
