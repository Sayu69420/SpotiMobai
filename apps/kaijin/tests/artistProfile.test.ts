import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Track } from '@kaijin-re-zero/shared';
import { createDbClient } from '../src/db/client.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';
import {
  ArtistProfileService,
  rankArtistTracks,
} from '../src/services/artistProfileService.js';
import {
  parsePublishedDaysAgo,
  parseYoutubeViewCount,
} from '../src/services/fastYoutubeService.js';
import { LocalMusicService } from '../src/services/localMusicService.js';

function makeTrack(id: string, title: string, author = 'YOASOBI'): Track {
  return {
    encoded: '',
    identifier: id,
    title,
    author,
    durationMs: 210_000,
    isStream: false,
    isSeekable: true,
    uri: `https://www.youtube.com/watch?v=${id}`,
    artworkUrl: null,
    source: 'ytmusic',
    localPath: null,
  };
}

describe('ArtistProfileService & Metadata Parsers', () => {
  it('parses YouTube view counts and relative publish dates accurately', () => {
    assert.equal(parseYoutubeViewCount('123,456,789 views'), 123_456_789);
    assert.equal(parseYoutubeViewCount('4.2M views'), 4_200_000);
    assert.equal(parseYoutubeViewCount('850K views'), 850_000);
    assert.equal(parseYoutubeViewCount('1.1B views'), 1_100_000_000);
    assert.equal(parseYoutubeViewCount(''), null);

    assert.equal(parsePublishedDaysAgo('2 weeks ago'), 14);
    assert.equal(parsePublishedDaysAgo('3 years ago'), 1095);
    assert.equal(parsePublishedDaysAgo('Streamed 1 day ago'), 1);
    assert.equal(parsePublishedDaysAgo('3 hours ago'), 0);
    assert.equal(parsePublishedDaysAgo('unknown'), null);
  });

  it('hides unavailable sort keys rather than faking metrics', () => {
    const noMetrics = rankArtistTracks([
      {
        track: makeTrack('t1', 'Song 1'),
        viewCount: null,
        userPlays: 0,
        publishedLabel: null,
        publishedDaysAgo: null,
      },
    ]);
    assert.deepEqual(noMetrics.availableSorts, ['popularity']);

    const withAll = rankArtistTracks([
      {
        track: makeTrack('t1', 'Song 1'),
        viewCount: 5_000_000,
        userPlays: 3,
        publishedLabel: '1 year ago',
        publishedDaysAgo: 365,
      },
      {
        track: makeTrack('t2', 'Song 2'),
        viewCount: 50_000_000,
        userPlays: 0,
        publishedLabel: '2 months ago',
        publishedDaysAgo: 60,
      },
    ]);
    assert.deepEqual(withAll.availableSorts, ['popularity', 'views', 'userPlays', 'releaseDate']);
    assert.equal(withAll.totalUserPlays, 3);
  });

  it('caches artist profiles in SQLite artist_cache while hydrating live userPlays', async () => {
    const client = createDbClient(':memory:');
    const historyRepo = new HistoryRepository(client);
    const localMusic = new LocalMusicService('./nonexistent-dir', 'local');

    let remoteCalls = 0;
    const service = new ArtistProfileService(client, localMusic, async () => {
      remoteCalls += 1;
      return {
        imageUrl: 'https://example.com/artist.jpg',
        subscriberText: '6.5M subscribers',
        tracks: [
          {
            track: makeTrack('id-1', 'Idol'),
            viewCount: 100_000_000,
            publishedLabel: '1 year ago',
            publishedDaysAgo: 365,
          },
          {
            track: makeTrack('id-2', 'Racing Into The Night'),
            viewCount: 200_000_000,
            publishedLabel: '4 years ago',
            publishedDaysAgo: 1460,
          },
        ],
        releases: [],
      };
    });

    const first = await service.getArtistProfile('YOASOBI - Topic');
    assert.equal(remoteCalls, 1);
    assert.equal(first.sanitizedName, 'YOASOBI');
    assert.equal(first.totalUserPlays, 0);
    assert.equal(first.availableSorts.includes('userPlays'), false);

    // Record a real counted play for id-1, then fetch again -> cache hit + live userPlays!
    historyRepo.commitListeningSession({
      playSessionId: 'ps-artist-1',
      track: makeTrack('id-1', 'Idol'),
      deltaListenedMs: 150_000,
      totalListenedMs: 150_000,
      countedPlay: true,
    });

    const second = await service.getArtistProfile('YOASOBI');
    assert.equal(remoteCalls, 1, 'Expected SQLite artist_cache hit');
    assert.equal(second.totalUserPlays, 1);
    assert.equal(second.availableSorts.includes('userPlays'), true);
    assert.equal(second.tracks[0]?.track.identifier, 'id-1');

    client.close();
  });
});
