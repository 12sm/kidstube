const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');

jest.mock('../src/ytdlp', () => ({
  downloadVideo: jest.fn(async (id, dir) => ({ filePath: `${dir}/${id}.mp4`, fileSize: 1000 })),
}));

let db, offlineBuild;
beforeAll(() => { db = setupTestDb(); offlineBuild = require('../src/offlineBuild'); });
afterEach(() => teardownTestDb(db));

function watch(pid, vid, daysAgo) {
  db.getDb().prepare(`INSERT INTO watch_history (profile_id, video_id, progress_seconds, duration_seconds, watched_at)
    VALUES (?, ?, 60, 600, datetime('now', ?))`).run(pid, vid, `-${daysAgo} days`);
}

test('buildStash selects, persists rows, and marks downloaded', async () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'w1', channel_id: 'c1', duration_seconds: 600 });
  watch(5, 'w1', 1);

  const { selected } = await offlineBuild.buildStash(5, { targetMinutes: 30, topicTags: [], perChannelCap: 5 });
  expect(selected).toBeGreaterThanOrEqual(1);

  // buildStash awaits downloads in test (see impl note); row should be downloaded
  const stash = db.getOfflineStash(5);
  expect(stash.find(s => s.video_id === 'w1').status).toBe('downloaded');
  expect(stash.find(s => s.video_id === 'w1').file_size).toBe(1000);
});

test('a failed download marks the row failed, others continue', async () => {
  const { downloadVideo } = require('../src/ytdlp');
  downloadVideo.mockImplementationOnce(async () => { throw new Error('boom'); });
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'w1', channel_id: 'c1', duration_seconds: 600 });
  seedVideo(db, { video_id: 'w2', channel_id: 'c2', duration_seconds: 600 });
  watch(5, 'w1', 1); watch(5, 'w2', 2);

  await offlineBuild.buildStash(5, { targetMinutes: 60, topicTags: [], perChannelCap: 5 });
  const stash = db.getOfflineStash(5);
  const statuses = stash.map(s => s.status).sort();
  expect(statuses).toContain('failed');
  expect(statuses).toContain('downloaded');
});

describe('parseRange', () => {
  test('returns null when no range header is present', () => {
    expect(offlineBuild.parseRange(undefined, 1000)).toBeNull();
  });

  test('parses a bounded range', () => {
    expect(offlineBuild.parseRange('bytes=0-499', 1000)).toEqual({ start: 0, end: 499 });
  });

  test('parses an open-ended range', () => {
    expect(offlineBuild.parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
  });

  test('parses a suffix range (previously crashed with m[1] on null match)', () => {
    expect(offlineBuild.parseRange('bytes=-200', 1000)).toEqual({ start: 800, end: 999 });
  });

  test('clamps end to size - 1 when it exceeds the file size', () => {
    expect(offlineBuild.parseRange('bytes=0-100000', 1000)).toEqual({ start: 0, end: 999 });
  });

  test('returns null when the range start is beyond the file size (unsatisfiable)', () => {
    expect(offlineBuild.parseRange('bytes=2000-3000', 1000)).toBeNull();
  });

  test('returns null for a malformed header', () => {
    expect(offlineBuild.parseRange('garbage', 1000)).toBeNull();
  });
});

describe('formatForQuality + buildStash quality threading', () => {
  test('formatForQuality maps presets and defaults to 360p', () => {
    expect(offlineBuild.formatForQuality('360p')).toBe(offlineBuild.QUALITY_FORMATS['360p']);
    expect(offlineBuild.formatForQuality('480p')).toContain('height<=480');
    expect(offlineBuild.formatForQuality('720p')).toContain('height<=720');
    // unknown / undefined quality falls back to the reliable 360p ladder
    expect(offlineBuild.formatForQuality('bogus')).toBe(offlineBuild.QUALITY_FORMATS['360p']);
    expect(offlineBuild.formatForQuality(undefined)).toBe(offlineBuild.QUALITY_FORMATS['360p']);
  });

  test('every preset ladder falls back to itag 18 so a video never fails for lack of format', () => {
    for (const fmt of Object.values(offlineBuild.QUALITY_FORMATS)) {
      expect(fmt.split('/').some(seg => seg === '18')).toBe(true);
    }
  });

  test('every ladder forces H.264 (avc1) + AAC — iOS Safari cannot decode AV1', () => {
    for (const [q, fmt] of Object.entries(offlineBuild.QUALITY_FORMATS)) {
      // no AV1/VP9 selectors, and every merged rendition pins avc1 video + mp4a audio.
      expect(fmt).not.toMatch(/av01|vp9|av1/i);
      for (const seg of fmt.split('/')) {
        if (seg.includes('+')) {
          expect(seg).toContain('vcodec^=avc1');
          expect(seg).toContain('acodec^=mp4a');
        }
      }
      // itag 18 (the bare-number fallback) is itself H.264+AAC, so no assertion needed there.
      expect(q).toMatch(/360p|480p|720p/);
    }
  });

  test('buildStash passes the quality-resolved format down to downloadVideo', async () => {
    const { downloadVideo } = require('../src/ytdlp');
    downloadVideo.mockClear();
    seedProfile(db, { id: 5, name: 'Emery' });
    seedVideo(db, { video_id: 'w1', channel_id: 'c1', duration_seconds: 600 });
    watch(5, 'w1', 1);

    await offlineBuild.buildStash(5, { targetMinutes: 30, topicTags: [], perChannelCap: 5, quality: '480p' });

    expect(downloadVideo).toHaveBeenCalled();
    const [, , opts] = downloadVideo.mock.calls[0];
    expect(opts.format).toContain('height<=480');
  });
});

describe('downloadFlagged', () => {
  test('appends flagged videos to the stash and downloads them, skipping already-downloaded', async () => {
    seedProfile(db, { id: 5, name: 'Emery' });
    seedVideo(db, { video_id: 'auto1', channel_id: 'c1', duration_seconds: 600 });
    seedVideo(db, { video_id: 'flag1', channel_id: 'c2', duration_seconds: 300 });
    seedVideo(db, { video_id: 'flag2', channel_id: 'c3', duration_seconds: 300 });
    // existing auto stash: auto1 already downloaded; flag1 also already downloaded
    db.replaceOfflineStash(5, [
      { video_id: 'auto1', reason: 'auto', position: 0, duration_seconds: 600 },
      { video_id: 'flag1', reason: 'auto', position: 1, duration_seconds: 300 },
    ]);
    db.updateOfflineStashItem(5, 'auto1', { status: 'downloaded', file_path: '/d/auto1.mp4', file_size: 1 });
    db.updateOfflineStashItem(5, 'flag1', { status: 'downloaded', file_path: '/d/flag1.mp4', file_size: 1 });
    // flag1 (already downloaded) and flag2 (new) are flagged
    db.addOfflineFlag(5, 'flag1');
    db.addOfflineFlag(5, 'flag2');

    const { queued } = await offlineBuild.downloadFlagged(5, { quality: '360p' });
    expect(queued).toBe(1); // only flag2 (flag1 already downloaded → skipped)

    const stash = db.getOfflineStash(5);
    expect(stash.map(s => s.video_id).sort()).toEqual(['auto1', 'flag1', 'flag2']); // appended, not replaced
    expect(stash.find(s => s.video_id === 'flag2')).toMatchObject({ status: 'downloaded', reason: 'flagged' });
  });
});
