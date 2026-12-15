import { io, type Socket } from 'socket.io-client';
import {
  ServerSocketEventSchemas,
  type BridgeSettings,
  type ClientToServerEvents,
  type LibraryUpdatePayload,
  type LogEntry,
  type PlayerState,
  type QueueState,
  type RemoteCommandPayload,
  type RemoteStatus,
  type ServerToClientEvents,
  type StateSnapshotPayload,
  type ToastPayload,
} from '@kaijin-re-zero/shared';
import type { z } from 'zod';

export type TypedKaijinSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface SocketHandlers {
  onConnect: () => void;
  onDisconnect: (reason: string) => void;
  onConnectError: (error: Error) => void;
  onStateSnapshot: (payload: StateSnapshotPayload) => void;
  onPlayerUpdate: (payload: PlayerState) => void;
  onQueueUpdate: (payload: QueueState) => void;
  onLibraryUpdate: (payload: LibraryUpdatePayload) => void;
  onSettingsUpdate: (payload: BridgeSettings) => void;
  onToastNotify: (payload: ToastPayload) => void;
  onDiagnosticsLog?: (entry: LogEntry) => void;
  onRemoteStatus?: (status: RemoteStatus) => void;
  onRemoteCommand?: (command: RemoteCommandPayload) => void;
}

function parseSocketPayload<T>(schema: z.ZodType<T>, payload: unknown, eventName: string): T {
  const result = schema.safeParse(payload);
  if (result.success) {
    return result.data;
  }
  console.warn(`[SpotiMobai Socket] Schema validation warning on "${eventName}":`, result.error.issues);
  return payload as T;
}

/**
 * In-process replacement for the socket.io connection (used by the mobile engine).
 * When installed, KaijinSocketManager delegates connect/emit/subscriptions to it.
 */
export interface LocalSocketBridge {
  connect(bridgeUrl: string, token: string, handlers: SocketHandlers): void;
  disconnect(): void;
  isConnected(): boolean;
  emit(event: keyof ClientToServerEvents, payload: unknown): boolean;
  subscribeDiagnostics(cb: (entry: LogEntry) => void): () => void;
  onRemoteStatus(cb: (status: RemoteStatus) => void): () => void;
}

let localBridge: LocalSocketBridge | null = null;

export function setLocalSocketBridge(bridge: LocalSocketBridge | null): void {
  if (localBridge && localBridge !== bridge) {
    localBridge.disconnect();
  }
  localBridge = bridge;
}

class KaijinSocketManager {
  private socket: TypedKaijinSocket | null = null;
  private handlers: SocketHandlers | null = null;
  private onOnlineListener: (() => void) | null = null;
  private onVisibilityListener: (() => void) | null = null;
  private diagnosticsListeners = new Set<(entry: LogEntry) => void>();
  private remoteStatusListeners = new Set<(status: RemoteStatus) => void>();

  connect(bridgeUrl: string, token: string, handlers: SocketHandlers): void {
    this.disconnect();
    this.handlers = handlers;

    if (localBridge) {
      localBridge.connect(bridgeUrl, token, handlers);
      return;
    }

    const cleanUrl = bridgeUrl.replace(/\/+$/, '');
    const socket: TypedKaijinSocket = io(cleanUrl, {
      auth: { token: token.trim() },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 4000,
      randomizationFactor: 0.25,
      timeout: 10000,
    });

    socket.on('connect', () => {
      this.handlers?.onConnect();
      socket.emit('state:request', {});
      if (this.diagnosticsListeners.size > 0) {
        socket.emit('diagnostics:subscribe');
      }
    });

    socket.on('disconnect', (reason) => {
      this.handlers?.onDisconnect(reason);
    });

    socket.on('connect_error', (err) => {
      this.handlers?.onConnectError(err);
    });

    socket.on('state:snapshot', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['state:snapshot'],
        raw,
        'state:snapshot',
      );
      this.handlers?.onStateSnapshot(payload);
    });

    socket.on('player:update', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['player:update'],
        raw,
        'player:update',
      );
      this.handlers?.onPlayerUpdate(payload);
    });

    socket.on('queue:update', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['queue:update'],
        raw,
        'queue:update',
      );
      this.handlers?.onQueueUpdate(payload);
    });

    socket.on('library:update', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['library:update'],
        raw,
        'library:update',
      );
      this.handlers?.onLibraryUpdate(payload);
    });

    socket.on('settings:update', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['settings:update'],
        raw,
        'settings:update',
      );
      this.handlers?.onSettingsUpdate(payload);
    });

    socket.on('toast:notify', (raw) => {
      const payload = parseSocketPayload(
        ServerSocketEventSchemas['toast:notify'],
        raw,
        'toast:notify',
      );
      this.handlers?.onToastNotify(payload);
    });

    socket.on('diagnostics:log', (raw) => {
      const entry = parseSocketPayload(
        ServerSocketEventSchemas['diagnostics:log'],
        raw,
        'diagnostics:log',
      );
      this.handlers?.onDiagnosticsLog?.(entry);
      for (const cb of this.diagnosticsListeners) {
        cb(entry);
      }
    });

    socket.on('remote:status', (raw) => {
      const status = parseSocketPayload(
        ServerSocketEventSchemas['remote:status'],
        raw,
        'remote:status',
      );
      this.handlers?.onRemoteStatus?.(status);
      for (const cb of this.remoteStatusListeners) {
        cb(status);
      }
    });

    socket.on('remote:command', (raw) => {
      const command = parseSocketPayload(
        ServerSocketEventSchemas['remote:command'],
        raw,
        'remote:command',
      );
      this.handlers?.onRemoteCommand?.(command);
    });

    this.socket = socket;

    const resyncOrReconnect = () => {
      if (!this.socket) return;
      if (this.socket.connected) {
        this.socket.emit('state:request', {});
      } else {
        this.socket.connect();
      }
    };

    if (typeof window !== 'undefined') {
      this.onOnlineListener = resyncOrReconnect;
      window.addEventListener('online', this.onOnlineListener);
    }
    if (typeof document !== 'undefined') {
      this.onVisibilityListener = () => {
        if (document.visibilityState === 'visible') {
          resyncOrReconnect();
        }
      };
      document.addEventListener('visibilitychange', this.onVisibilityListener);
    }
  }

  disconnect(): void {
    if (typeof window !== 'undefined' && this.onOnlineListener) {
      window.removeEventListener('online', this.onOnlineListener);
      this.onOnlineListener = null;
    }
    if (typeof document !== 'undefined' && this.onVisibilityListener) {
      document.removeEventListener('visibilitychange', this.onVisibilityListener);
      this.onVisibilityListener = null;
    }
    if (localBridge) {
      localBridge.disconnect();
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }

  isConnected(): boolean {
    if (localBridge) return localBridge.isConnected();
    return this.socket?.connected ?? false;
  }

  subscribeDiagnostics(cb: (entry: LogEntry) => void): () => void {
    const wasEmpty = this.diagnosticsListeners.size === 0;
    this.diagnosticsListeners.add(cb);
    if (localBridge) {
      const unsubLocal = localBridge.subscribeDiagnostics(cb);
      return () => {
        this.diagnosticsListeners.delete(cb);
        unsubLocal();
      };
    }
    if (wasEmpty && this.socket?.connected) {
      this.socket.emit('diagnostics:subscribe');
    }
    return () => {
      this.diagnosticsListeners.delete(cb);
      if (this.diagnosticsListeners.size === 0 && this.socket?.connected) {
        this.socket.emit('diagnostics:unsubscribe');
      }
    };
  }

  onRemoteStatus(cb: (status: RemoteStatus) => void): () => void {
    this.remoteStatusListeners.add(cb);
    if (localBridge) {
      const unsubLocal = localBridge.onRemoteStatus(cb);
      return () => {
        this.remoteStatusListeners.delete(cb);
        unsubLocal();
      };
    }
    return () => {
      this.remoteStatusListeners.delete(cb);
    };
  }

  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...args: Parameters<ClientToServerEvents[K]>
  ): boolean {
    if (localBridge) {
      return localBridge.emit(event, args[0] as unknown);
    }
    if (!this.socket || !this.socket.connected) {
      return false;
    }
    this.socket.emit(event, ...args);
    return true;
  }
}

export const socketClient = new KaijinSocketManager();
