import { PlaybackSessionSchema, type PlaybackSession } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';

export class SessionRepository {
  constructor(private readonly client: DbClient) {}

  get(): PlaybackSession | null {
    const row = this.client.sqlite
      .prepare<[], { payload_json: string }>('SELECT payload_json FROM session_state WHERE id = 1')
      .get();
    if (!row) return null;
    try {
      const parsed = PlaybackSessionSchema.safeParse(JSON.parse(row.payload_json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  save(session: PlaybackSession): void {
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `
        INSERT INTO session_state (id, payload_json, updated_at)
        VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(JSON.stringify(session), now);
  }

  clear(): void {
    this.client.sqlite.prepare('DELETE FROM session_state WHERE id = 1').run();
  }
}
