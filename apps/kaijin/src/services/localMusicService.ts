import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFile, selectCover } from 'music-metadata';
import {
  LOCAL_AUDIO_EXTS,
  type LavalinkMode,
  type LocalAudioFile,
  type LocalAudioFormat,
  type Track,
} from '@kaijin-re-zero/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('service:local-music');

const EXT_TO_FORMAT: Record<string, LocalAudioFormat> = {
  '.mp3': 'mp3',
  '.flac': 'flac',
  '.wav': 'wav',
  '.ogg': 'ogg',
};

const EXT_SET = new Set<string>(LOCAL_AUDIO_EXTS);

export interface CachedArtwork {
  buffer: Buffer;
  mimeType: string;
}

interface IndexedLocalFile {
  file: LocalAudioFile;
  absPath: string;
  dockerPath: string;
  normalizedAbs: string;
}

function makeFileId(posixRelativePath: string): string {
  return crypto
    .createHash('sha1')
    .update(posixRelativePath.toLowerCase())
    .digest('base64url')
    .slice(0, 16);
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

function parseFilenameFallback(filename: string): { title: string; artist: string } {
  const base = path.parse(filename).name.trim();
  const dashIdx = base.indexOf(' - ');
  if (dashIdx > 0 && dashIdx < base.length - 3) {
    return {
      artist: base.slice(0, dashIdx).trim() || 'Unknown Artist',
      title: base.slice(dashIdx + 3).trim() || base,
    };
  }
  return {
    title: base || filename,
    artist: 'Unknown Artist',
  };
}

export class LocalMusicService {
  private musicDir: string;
  private readonly lavalinkMode: LavalinkMode;
  private filesById = new Map<string, IndexedLocalFile>();
  private filesByPath = new Map<string, IndexedLocalFile>();
  private artworkCache = new Map<string, CachedArtwork>();
  private scanningPromise: Promise<LocalAudioFile[]> | null = null;

  constructor(musicDir: string, lavalinkMode: LavalinkMode) {
    this.musicDir = path.resolve(musicDir);
    this.lavalinkMode = lavalinkMode;
  }

  getMusicDir(): string {
    return this.musicDir;
  }

  async setMusicDir(newDir: string): Promise<LocalAudioFile[]> {
    this.musicDir = path.resolve(newDir);
    return this.rescan();
  }

  async rescan(): Promise<LocalAudioFile[]> {
    if (this.scanningPromise) {
      return this.scanningPromise;
    }

    this.scanningPromise = this.performScan().finally(() => {
      this.scanningPromise = null;
    });
    return this.scanningPromise;
  }

  private async performScan(): Promise<LocalAudioFile[]> {
    const nextById = new Map<string, IndexedLocalFile>();
    const nextByPath = new Map<string, IndexedLocalFile>();
    const nextArtwork = new Map<string, CachedArtwork>();

    let stat;
    try {
      stat = await fs.stat(this.musicDir);
    } catch {
      log.warn(`Local music directory does not exist yet: ${this.musicDir}`);
      this.filesById = nextById;
      this.filesByPath = nextByPath;
      this.artworkCache = nextArtwork;
      return [];
    }

    if (!stat.isDirectory()) {
      log.warn(`Configured MUSIC_DIR is not a directory: ${this.musicDir}`);
      this.filesById = nextById;
      this.filesByPath = nextByPath;
      this.artworkCache = nextArtwork;
      return [];
    }

    const audioPaths = await this.walkDirectory(this.musicDir);

    for (const absPath of audioPaths) {
      try {
        const fileStat = await fs.stat(absPath);
        const relNative = path.relative(this.musicDir, absPath);
        const relativePath = toPosix(relNative);
        const filename = path.basename(absPath);
        const ext = path.extname(filename).toLowerCase();
        const format = EXT_TO_FORMAT[ext];
        if (!format) continue;

        const id = makeFileId(relativePath);
        const fallback = parseFilenameFallback(filename);

        let title = fallback.title;
        let artist = fallback.artist;
        let album: string | null = null;
        let durationMs = 0;
        let hasArtwork = false;
        let replayGainDb: number | null = null;
        let loudnessDb: number | null = null;

        try {
          const meta = await parseFile(absPath, { duration: true });
          if (meta.common.title?.trim()) title = meta.common.title.trim();
          if (meta.common.artist?.trim()) {
            artist = meta.common.artist.trim();
          } else if (meta.common.albumArtist?.trim()) {
            artist = meta.common.albumArtist.trim();
          }
          if (meta.common.album?.trim()) album = meta.common.album.trim();
          if (meta.format.duration && Number.isFinite(meta.format.duration)) {
            durationMs = Math.max(0, Math.round(meta.format.duration * 1000));
          }

          const rawRg =
            meta.common.replayGainTrackGain?.dB ?? meta.common.replayGainAlbumGain?.dB;
          if (typeof rawRg === 'number' && Number.isFinite(rawRg)) {
            replayGainDb = rawRg;
            loudnessDb = -(replayGainDb + 4);
          }

          const cover = selectCover(meta.common.picture) ?? meta.common.picture?.[0];
          if (cover && cover.data && cover.data.length > 0) {
            nextArtwork.set(id, {
              buffer: Buffer.from(cover.data),
              mimeType: cover.format || 'image/jpeg',
            });
            hasArtwork = true;
          }
        } catch (metaErr) {
          log.debug(`Metadata read fallback for ${relativePath}:`, metaErr);
        }

        const file: LocalAudioFile = {
          id,
          filename,
          relativePath,
          title,
          artist,
          album,
          durationMs,
          format,
          sizeBytes: fileStat.size,
          artworkUrl: hasArtwork ? `/api/local/artwork/${id}` : null,
          loudnessDb,
          replayGainDb,
        };

        const dockerPath = `/music/${relativePath}`;
        const normalizedAbs = path.normalize(absPath).toLowerCase();
        const indexed: IndexedLocalFile = {
          file,
          absPath,
          dockerPath,
          normalizedAbs,
        };

        nextById.set(id, indexed);
        nextByPath.set(relativePath.toLowerCase(), indexed);
        nextByPath.set(dockerPath.toLowerCase(), indexed);
        nextByPath.set(normalizedAbs, indexed);
      } catch (err) {
        log.warn(`Skipping unreadable local audio file ${absPath}:`, err);
      }
    }

    this.filesById = nextById;
    this.filesByPath = nextByPath;
    this.artworkCache = nextArtwork;

    const list = this.listFiles();
    log.info(`Scanned ${list.length} local audio file(s) in ${this.musicDir}`);
    return list;
  }

  private async walkDirectory(dir: string): Promise<string[]> {
    const found: string[] = [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return found;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = await this.walkDirectory(full);
        found.push(...nested);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (EXT_SET.has(ext)) {
          found.push(full);
        }
      }
    }

    return found;
  }

  listFiles(query?: string): LocalAudioFile[] {
    const all = Array.from(this.filesById.values()).map((entry) => entry.file);
    all.sort((a, b) => a.title.localeCompare(b.title));

    const trimmed = query?.trim().toLowerCase();
    if (!trimmed) return all;

    return all.filter(
      (f) =>
        f.title.toLowerCase().includes(trimmed) ||
        f.artist.toLowerCase().includes(trimmed) ||
        (f.album && f.album.toLowerCase().includes(trimmed)) ||
        f.filename.toLowerCase().includes(trimmed) ||
        f.relativePath.toLowerCase().includes(trimmed),
    );
  }

  getById(fileId: string): LocalAudioFile | null {
    return this.filesById.get(fileId)?.file ?? null;
  }

  getArtwork(fileId: string): CachedArtwork | null {
    return this.artworkCache.get(fileId) ?? null;
  }

  /**
   * Resolves the playback path Lavalink expects based on LAVALINK_MODE.
   * - docker: /music/<posix-relative-path>
   * - local: absolute OS path
   */
  resolveLavalinkIdentifier(fileIdOrPath: string): string | null {
    const trimmed = fileIdOrPath.trim();
    if (!trimmed) return null;

    const byId = this.filesById.get(trimmed);
    if (byId) {
      return this.lavalinkMode === 'docker' ? byId.dockerPath : byId.absPath;
    }

    const byPath =
      this.filesByPath.get(trimmed.toLowerCase()) ??
      this.filesByPath.get(path.normalize(trimmed).toLowerCase());
    if (byPath) {
      return this.lavalinkMode === 'docker' ? byPath.dockerPath : byPath.absPath;
    }

    // Also match exact filename case-insensitively
    for (const entry of this.filesById.values()) {
      if (entry.file.filename.toLowerCase() === trimmed.toLowerCase()) {
        return this.lavalinkMode === 'docker' ? entry.dockerPath : entry.absPath;
      }
    }

    return null;
  }

  findByLavalinkIdentifier(identifier: string): LocalAudioFile | null {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    const hit =
      this.filesById.get(trimmed) ??
      this.filesByPath.get(trimmed.toLowerCase()) ??
      this.filesByPath.get(path.normalize(trimmed).toLowerCase());
    return hit?.file ?? null;
  }

  toTrack(file: LocalAudioFile): Track {
    const playbackPath = this.resolveLavalinkIdentifier(file.id) ?? file.relativePath;
    return {
      encoded: '',
      identifier: playbackPath,
      title: file.title,
      author: file.artist,
      durationMs: file.durationMs,
      isStream: false,
      isSeekable: true,
      uri: playbackPath,
      artworkUrl: file.artworkUrl,
      source: 'local',
      isrc: null,
      localPath: file.relativePath,
      requester: null,
      loudnessDb: file.loudnessDb ?? null,
      replayGainDb: file.replayGainDb ?? null,
    };
  }
}
