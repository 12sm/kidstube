// backend/tests/offlineSelect.test.js
const { setupTestDb, seedProfile, seedVideo, seedTag, teardownTestDb } = require('./helpers/testDb');
const { selectOfflineVideos } = require('../src/offlineSelect');

let db;
beforeAll(() => { db = setupTestDb(); });
afterEach(() => teardownTestDb(db));

function watch(profileId, videoId, daysAgo) {
  db.getDb().prepare(`
    INSERT INTO watch_history (profile_id, video_id, progress_seconds, duration_seconds, watched_at)
    VALUES (?, ?, 60, 600, datetime('now', ?))
  `).run(profileId, videoId, `-${daysAgo} days`);
}

test('history block picks recently-watched approved videos, newest first', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'w1', channel_id: 'c1', duration_seconds: 600 });
  seedVideo(db, { video_id: 'w2', channel_id: 'c1', duration_seconds: 600 });
  watch(5, 'w1', 5);
  watch(5, 'w2', 1);
  const picks = selectOfflineVideos(5, { targetMinutes: 60, topicTags: [], perChannelCap: 10 });
  const ids = picks.map(p => p.video_id);
  expect(ids).toContain('w1');
  expect(ids).toContain('w2');
  expect(ids.indexOf('w2')).toBeLessThan(ids.indexOf('w1')); // newest first
  expect(picks.find(p => p.video_id === 'w2').reason).toMatch(/watched/);
});

test('per-channel cap limits videos from one channel', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  for (let i = 0; i < 6; i++) {
    seedVideo(db, { video_id: `v${i}`, channel_id: 'c1', duration_seconds: 600 });
    watch(5, `v${i}`, i + 1);
  }
  const picks = selectOfflineVideos(5, { targetMinutes: 600, topicTags: [], perChannelCap: 3 });
  expect(picks.filter(p => p.channel_id === 'c1').length).toBeLessThanOrEqual(3);
});

test('topic block picks approved videos by tag, tagged reason', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 't1', channel_id: 'cx', duration_seconds: 600 });
  seedTag(db, 't1', 'cats');
  const picks = selectOfflineVideos(5, { targetMinutes: 60, topicTags: ['cats'], perChannelCap: 10 });
  const t1 = picks.find(p => p.video_id === 't1');
  expect(t1).toBeTruthy();
  expect(t1.reason).toBe('topic: cats');
});

test('fills to target and dedupes across blocks', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'dup', channel_id: 'c1', duration_seconds: 600 });
  seedTag(db, 'dup', 'cats');
  watch(5, 'dup', 1);
  const picks = selectOfflineVideos(5, { targetMinutes: 60, topicTags: ['cats'], perChannelCap: 10 });
  expect(picks.filter(p => p.video_id === 'dup').length).toBe(1); // not double-counted
});

test('topic reason labels the tag that actually matched (LIKE fallback, multiple tags)', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  // No tag row — matches only via title LIKE fallback for "dogs", not "cats".
  seedVideo(db, { video_id: 'dogvid', channel_id: 'cx', title: 'Cute dogs playing', duration_seconds: 600 });
  const picks = selectOfflineVideos(5, { targetMinutes: 60, topicTags: ['cats', 'dogs'], perChannelCap: 10 });
  const dogvid = picks.find(p => p.video_id === 'dogvid');
  expect(dogvid).toBeTruthy();
  expect(dogvid.reason).toBe('topic: dogs');
});

test('topic block prefers unwatched videos over watched ones', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'watched-cat', channel_id: 'c1', duration_seconds: 600 });
  seedVideo(db, { video_id: 'unwatched-cat', channel_id: 'c2', duration_seconds: 600 });
  seedTag(db, 'watched-cat', 'cats');
  seedTag(db, 'unwatched-cat', 'cats');
  // Watched 30 days ago: outside the 7-day recency window used by the history
  // block, so it won't be picked up by recentlyWatched/freshFromTopChannels first —
  // it only reaches the topic block, where is_watched should push it after unwatched-cat.
  watch(5, 'watched-cat', 30);
  const picks = selectOfflineVideos(5, { targetMinutes: 20, topicTags: ['cats'], perChannelCap: 10 });
  const ids = picks.map(p => p.video_id);
  expect(ids).toContain('unwatched-cat');
  expect(ids).toContain('watched-cat');
  expect(ids.indexOf('unwatched-cat')).toBeLessThan(ids.indexOf('watched-cat'));
});

test('any-approved fallback fills a non-empty stash when there is no history or topic match', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'catalog1', channel_id: 'c1', duration_seconds: 600 });
  seedVideo(db, { video_id: 'catalog2', channel_id: 'c2', duration_seconds: 600 });
  // No watch_history, no tags — recentlyWatched/freshFromTopChannels/topicMatches are all empty.
  const picks = selectOfflineVideos(5, { targetMinutes: 60, topicTags: [], perChannelCap: 10 });
  expect(picks.length).toBeGreaterThan(0);
});
