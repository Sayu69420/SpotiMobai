import crypto from 'node:crypto';
import os from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import type { RemoteStatus } from '@kaijin-re-zero/shared';
import type { PlayerController } from '../audio/playerController.js';
import type { KaijinConfig } from '../config.js';
import { verifyToken } from '../bridge/auth.js';
import { badRequest } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import type { DiscoveryService } from './discoveryService.js';

const log = createLogger('service:lan-remote');

function detectLanIpv4(): string | null {
  const nets = os.networkInterfaces();
  const candidates: string[] = [];

  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        candidates.push(info.address);
      }
    }
  }

  // Prefer private LAN ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
  const preferred =
    candidates.find((ip) => ip.startsWith('192.168.')) ??
    candidates.find((ip) => ip.startsWith('10.')) ??
    candidates.find((ip) => /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) ??
    candidates[0];

  return preferred ?? null;
}

function generatePairCode(): string {
  return crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
}

const REMOTE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>Kaijin · Mobile Remote</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; }
  body {
    min-height: 100dvh; background: radial-gradient(circle at 20% 10%, #1f2433, #0b0c10 70%);
    color: #f4f4f5; display: flex; justify-content: center; padding: 18px;
  }
  .shell { width: 100%; max-width: 420px; display: flex; flex-direction: column; gap: 14px; }
  .card {
    background: rgba(24, 24, 27, 0.72); backdrop-filter: blur(20px) saturate(160%);
    -webkit-backdrop-filter: blur(20px) saturate(160%);
    border: 1px solid rgba(255,255,255,0.1); border-radius: 20px; padding: 18px;
    box-shadow: 0 18px 40px rgba(0,0,0,0.45);
  }
  .header { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: #a1a1aa; }
  .dot { width: 8px; height: 8px; border-radius: 999px; background: #22c55e; display: inline-block; margin-right: 6px; }
  .np { display: flex; gap: 14px; align-items: center; }
  .art { width: 68px; height: 68px; border-radius: 14px; background: #27272a; object-fit: cover; flex-shrink: 0; }
  .meta { min-width: 0; flex: 1; }
  .title { font-weight: 600; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .artist { font-size: 13px; color: #a1a1aa; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .controls { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-top: 16px; }
  button {
    background: rgba(255,255,255,0.08); color: #f4f4f5; border: 1px solid rgba(255,255,255,0.1);
    border-radius: 12px; padding: 11px 6px; font-size: 14px; font-weight: 500; cursor: pointer;
    transition: transform .12s ease, background .15s ease;
  }
  button:active { transform: scale(0.96); background: rgba(255,255,255,0.16); }
  button.primary { background: rgba(255,255,255,0.92); color: #09090b; border-color: transparent; }
  .vol-row { display: flex; align-items: center; gap: 10px; margin-top: 14px; font-size: 12px; color: #a1a1aa; }
  input[type="range"] { flex: 1; accent-color: #f4f4f5; }
  .search-row { display: flex; gap: 8px; }
  input[type="text"] {
    flex: 1; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12);
    border-radius: 12px; padding: 10px 12px; color: #f4f4f5; font-size: 14px; outline: none;
  }
  .list { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; max-height: 240px; overflow-y: auto; }
  .item {
    display: flex; justify-content: space-between; align-items: center; gap: 10px;
    padding: 8px 10px; border-radius: 12px; background: rgba(255,255,255,0.04); font-size: 13px;
  }
  .item-text { min-width: 0; flex: 1; }
  .item-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
  .item-sub { font-size: 11px; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="shell">
  <div class="header">
    <span><span class="dot"></span>Kaijin Remote</span>
    <span id="statusText">Ready</span>
  </div>

  <div id="pairCard" class="card hidden">
    <div style="font-weight:600;margin-bottom:8px;">Pair with Spotibai</div>
    <p style="font-size:13px;color:#a1a1aa;margin-bottom:12px;">Enter the 6-character code shown in Spotibai Settings &rarr; Remote.</p>
    <div class="search-row">
      <input id="pairCodeInput" type="text" placeholder="PAIR CODE" maxlength="8" />
      <button class="primary" id="pairBtn" style="padding:10px 16px;">Pair</button>
    </div>
    <div id="pairErr" style="color:#f87171;font-size:12px;margin-top:8px;"></div>
  </div>

  <div id="mainUi" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
    <div class="card">
      <div class="np">
        <img id="art" class="art" alt="" />
        <div class="meta">
          <div id="trackTitle" class="title">Nothing Playing</div>
          <div id="trackArtist" class="artist">Kaijin Idle</div>
        </div>
      </div>
      <div class="controls">
        <button id="prevBtn">&#8249;</button>
        <button id="toggleBtn" class="primary">&#9654;</button>
        <button id="nextBtn">&#8250;</button>
        <button id="loopBtn">&#8635;</button>
        <button id="shuffleBtn">&#8644;</button>
      </div>
      <div class="vol-row">
        <span>Vol</span>
        <input id="volSlider" type="range" min="0" max="150" value="80" />
        <span id="volVal">80%</span>
      </div>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button id="dailyBtn" style="flex:1;">Play Daily Mix</button>
        <button id="stopBtn" style="padding:11px 16px;">Stop</button>
      </div>
    </div>

    <div class="card">
      <div class="search-row">
        <input id="searchInput" type="text" placeholder="Search or paste URL..." />
        <button id="searchBtn" style="padding:10px 14px;">Go</button>
      </div>
      <div id="results" class="list"></div>
    </div>
  </div>
</div>
<script>
(() => {
  const STORAGE_KEY = 'kaijin_remote_session';
  let sessionToken = localStorage.getItem(STORAGE_KEY) || '';
  const $ = (id) => document.getElementById(id);

  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (sessionToken) headers['X-Remote-Session'] = sessionToken;
    const res = await fetch(path, { ...opts, headers });
    if (res.status === 401) {
      sessionToken = '';
      localStorage.removeItem(STORAGE_KEY);
      showPair();
      throw new Error('Unauthorized');
    }
    return res.json();
  }

  function showPair() {
    $('pairCard').classList.remove('hidden');
    $('mainUi').style.display = 'none';
  }
  function showMain() {
    $('pairCard').classList.add('hidden');
    $('mainUi').style.display = 'flex';
  }

  async function pairWithCode(code) {
    $('pairErr').textContent = '';
    const res = await fetch('/remote/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.trim().toUpperCase() }),
    });
    const data = await res.json();
    if (!res.ok || !data.sessionToken) {
      $('pairErr').textContent = data?.error?.message || 'Invalid pair code';
      showPair();
      return;
    }
    sessionToken = data.sessionToken;
    localStorage.setItem(STORAGE_KEY, sessionToken);
    history.replaceState({}, '', '/remote');
    showMain();
    await refreshState();
  }

  async function refreshState() {
    if (!sessionToken) return;
    try {
      const data = await api('/remote/api/state');
      const p = data.player;
      $('trackTitle').textContent = p?.currentTrack?.title || 'Nothing Playing';
      $('trackArtist').textContent = p?.currentTrack?.author || 'Idle';
      $('art').src = p?.currentTrack?.artworkUrl || '';
      $('art').style.opacity = p?.currentTrack?.artworkUrl ? '1' : '0.2';
      $('toggleBtn').textContent = p?.playing && !p?.paused ? '❚❚' : '▶';
      $('volSlider').value = p?.volume ?? 80;
      $('volVal').textContent = (p?.volume ?? 80) + '%';
      $('statusText').textContent = p?.queueLength ? p.queueLength + ' queued' : 'Connected';
    } catch {}
  }

  $('pairBtn').onclick = () => pairWithCode($('pairCodeInput').value);
  $('prevBtn').onclick = () => api('/remote/api/previous', { method: 'POST', body: '{}' }).then(refreshState);
  $('toggleBtn').onclick = () => api('/remote/api/toggle', { method: 'POST', body: '{}' }).then(refreshState);
  $('nextBtn').onclick = () => api('/remote/api/skip', { method: 'POST', body: '{}' }).then(refreshState);
  $('loopBtn').onclick = () => api('/remote/api/loop', { method: 'POST', body: '{}' }).then(refreshState);
  $('shuffleBtn').onclick = () => api('/remote/api/shuffle', { method: 'POST', body: '{}' }).then(refreshState);
  $('stopBtn').onclick = () => api('/remote/api/stop', { method: 'POST', body: '{}' }).then(refreshState);
  $('dailyBtn').onclick = () => api('/remote/api/daily-mix/play', { method: 'POST', body: '{}' }).then(refreshState);

  let volTimer = null;
  $('volSlider').oninput = (e) => {
    const val = Number(e.target.value);
    $('volVal').textContent = val + '%';
    clearTimeout(volTimer);
    volTimer = setTimeout(() => {
      api('/remote/api/volume', { method: 'POST', body: JSON.stringify({ volume: val }) });
    }, 100);
  };

  async function doSearch() {
    const q = $('searchInput').value.trim();
    if (!q) return;
    $('results').innerHTML = '<div style="font-size:12px;color:#a1a1aa;">Searching...</div>';
    const data = await api('/remote/api/search?q=' + encodeURIComponent(q));
    const tracks = data.tracks || [];
    $('results').innerHTML = '';
    for (const t of tracks.slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML = '<div class="item-text"><div class="item-title"></div><div class="item-sub"></div></div><button style="padding:6px 10px;font-size:12px;">Play</button>';
      row.querySelector('.item-title').textContent = t.title;
      row.querySelector('.item-sub').textContent = t.author;
      row.querySelector('button').onclick = () => {
        api('/remote/api/play', { method: 'POST', body: JSON.stringify({ track: t }) }).then(refreshState);
      };
      $('results').appendChild(row);
    }
  }
  $('searchBtn').onclick = doSearch;
  $('searchInput').onkeydown = (e) => { if (e.key === 'Enter') doSearch(); };

  const params = new URLSearchParams(location.search);
  const urlCode = params.get('code');
  if (urlCode) {
    pairWithCode(urlCode);
  } else if (sessionToken) {
    showMain();
    refreshState();
  } else {
    showPair();
  }
  setInterval(refreshState, 3000);
})();
</script>
</body>
</html>`;

export class LanRemoteService {
  private enabled = false;
  private server: FastifyInstance | null = null;
  private lanIp: string | null = null;
  private pairCode: string | null = null;
  private qrDataUrl: string | null = null;
  private readonly sessions = new Set<string>();
  private statusListeners = new Set<(status: RemoteStatus) => void>();

  constructor(
    private readonly config: KaijinConfig,
    private readonly controller: PlayerController,
    private readonly discoveryService: DiscoveryService,
  ) {}

  onStatusChange(cb: (status: RemoteStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const cb of this.statusListeners) {
      try {
        cb(status);
      } catch {
        // Ignore listener errors
      }
    }
  }

  getStatus(): RemoteStatus {
    const port = this.config.bridgePort;
    const lanUrl = this.enabled && this.lanIp ? `http://${this.lanIp}:${port}/remote` : null;
    const pairUrl =
      lanUrl && this.pairCode ? `${lanUrl}?code=${encodeURIComponent(this.pairCode)}` : null;

    return {
      enabled: this.enabled,
      lanIp: this.lanIp ?? detectLanIpv4(),
      lanUrl,
      pairCode: this.enabled ? this.pairCode : null,
      pairUrl,
      qrDataUrl: this.enabled ? this.qrDataUrl : null,
      connectedClients: this.sessions.size,
    };
  }

  async setEnabled(enable: boolean): Promise<RemoteStatus> {
    if (enable === this.enabled) {
      return this.getStatus();
    }

    if (!enable) {
      await this.stopServer();
      this.enabled = false;
      this.pairCode = null;
      this.qrDataUrl = null;
      this.sessions.clear();
      this.emitStatus();
      return this.getStatus();
    }

    const ip = detectLanIpv4();
    if (!ip) {
      throw badRequest(
        'No active LAN IPv4 network interface found on this PC.',
        'NO_LAN_INTERFACE',
      );
    }

    this.lanIp = ip;
    this.pairCode = generatePairCode();
    await this.startServer(ip, this.config.bridgePort);
    this.enabled = true;
    await this.refreshQr();
    this.emitStatus();
    return this.getStatus();
  }

  async regeneratePairCode(): Promise<RemoteStatus> {
    if (!this.enabled) {
      return this.getStatus();
    }
    this.pairCode = generatePairCode();
    this.sessions.clear();
    await this.refreshQr();
    this.emitStatus();
    return this.getStatus();
  }

  private async refreshQr(): Promise<void> {
    const port = this.config.bridgePort;
    if (!this.lanIp || !this.pairCode) {
      this.qrDataUrl = null;
      return;
    }
    const pairUrl = `http://${this.lanIp}:${port}/remote?code=${encodeURIComponent(this.pairCode)}`;
    try {
      this.qrDataUrl = await QRCode.toDataURL(pairUrl, {
        width: 220,
        margin: 1,
        color: { dark: '#18181b', light: '#ffffff' },
      });
    } catch (err) {
      log.warn('Failed to generate LAN Remote QR code:', err);
      this.qrDataUrl = null;
    }
  }

  private async startServer(lanIp: string, port: number): Promise<void> {
    await this.stopServer();

    const app = Fastify({ logger: false, bodyLimit: 512 * 1024 });

    const requireSession = (headerVal: string | string[] | undefined): boolean => {
      if (typeof headerVal !== 'string' || !headerVal.trim()) return false;
      return this.sessions.has(headerVal.trim());
    };

    app.get('/', async (_req, reply) => {
      return reply.redirect('/remote');
    });

    app.get('/remote', async (_req, reply) => {
      return reply.type('text/html; charset=utf-8').send(REMOTE_HTML);
    });

    app.post<{ Body: { code?: string } }>('/remote/api/pair', async (req, reply) => {
      const provided = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
      if (!this.pairCode || !verifyToken(provided, this.pairCode)) {
        return reply.code(401).send({
          error: { code: 'INVALID_PAIR_CODE', message: 'Invalid pair code' },
        });
      }
      const sessionToken = crypto.randomBytes(24).toString('hex');
      this.sessions.add(sessionToken);
      this.emitStatus();
      return { sessionToken };
    });

    app.get('/remote/api/state', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return {
        player: this.controller.getPlayerState(),
        queue: this.controller.getQueueState(),
      };
    });

    app.post('/remote/api/toggle', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { player: await this.controller.toggle() };
    });

    app.post('/remote/api/skip', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { player: this.controller.skip() };
    });

    app.post('/remote/api/previous', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { player: await this.controller.previous() };
    });

    app.post('/remote/api/stop', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { player: await this.controller.stop() };
    });

    app.post('/remote/api/loop', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { player: await this.controller.cycleLoop() };
    });

    app.post('/remote/api/shuffle', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      return { queue: await this.controller.shuffle() };
    });

    app.post<{ Body: { volume?: number } }>('/remote/api/volume', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      const vol = Number(req.body?.volume);
      if (!Number.isFinite(vol)) {
        return reply.code(400).send({ error: { code: 'INVALID_VOLUME', message: 'Invalid volume' } });
      }
      return { player: this.controller.setVolume(vol) };
    });

    app.get<{ Querystring: { q?: string } }>('/remote/api/search', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      const q = (req.query?.q ?? '').trim();
      if (!q) return { tracks: [] };
      return this.controller.search(q, 'youtube', 10);
    });

    app.post<{ Body: { query?: string; track?: Parameters<PlayerController['playTracks']>[0]['tracks'][number] } }>(
      '/remote/api/play',
      async (req, reply) => {
        if (!requireSession(req.headers['x-remote-session'])) {
          return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
        }
        if (req.body?.track) {
          return this.controller.playTracks({ tracks: [req.body.track], mode: 'end' });
        }
        if (req.body?.query) {
          return this.controller.playQuery({ query: req.body.query, mode: 'end' });
        }
        return reply.code(400).send({ error: { code: 'MISSING_QUERY', message: 'Provide query or track' } });
      },
    );

    app.post('/remote/api/daily-mix/play', async (req, reply) => {
      if (!requireSession(req.headers['x-remote-session'])) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Pair required' } });
      }
      const mix = await this.discoveryService.getDailyMix(false);
      if (mix.tracks.length === 0) {
        return reply.code(400).send({ error: { code: 'DAILY_MIX_EMPTY', message: 'Daily Mix is empty' } });
      }
      return this.controller.playTracks({ tracks: mix.tracks, mode: 'now' });
    });

    await app.listen({ host: lanIp, port });
    this.server = app;
    log.info(`LAN Mobile Remote listening on http://${lanIp}:${port}/remote`);
  }

  private async stopServer(): Promise<void> {
    if (!this.server) return;
    const target = this.server;
    this.server = null;
    try {
      await target.close();
      log.info('LAN Mobile Remote companion server stopped');
    } catch (err) {
      log.warn('Error closing LAN Mobile Remote server:', err);
    }
  }

  async shutdown(): Promise<void> {
    this.enabled = false;
    this.sessions.clear();
    await this.stopServer();
  }
}
