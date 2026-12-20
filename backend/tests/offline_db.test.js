const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');

let db;
beforeAll(() => { db = setupTestDb(); });
afterEach(() => teardownTestDb(db));

function seed() {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'a', channel_id: 'c1', title: 'A', duration_seconds: 600 });
  seedVideo(db, { video_id: 'b', channel_id: 'c2', title: 'B', duration_seconds: 300 });
}

test('replaceOfflineStash inserts pending rows joined to videos', () => {
  seed();
  db.replaceOfflineStash(5, [
    { video_id: 'a', reason: 'watched 2d ago', position: 0, duration_seconds: 600 },
    { video_id: 'b', reason: 'topic: cats',    position: 1, duration_seconds: 300 },
  ]);
  const stash = db.getOfflineStash(5);
  expect(stash.map(s => s.video_id)).toEqual(['a', 'b']);
  expect(stash[0]).toMatchObject({ status: 'pending', reason: 'watched 2d ago', title: 'A' });
  expect(db.getOfflineStashVideoIds(5)).toEqual(['a', 'b']);
});

test('replaceOfflineStash is idempotent (wipes previous)', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  db.replaceOfflineStash(5, [{ video_id: 'b', reason: 'y', position: 0, duration_seconds: 300 }]);
  expect(db.getOfflineStashVideoIds(5)).toEqual(['b']);
});

test('updateOfflineStashItem sets status/file fields', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  db.updateOfflineStashItem(5, 'a', { status: 'downloaded', file_path: '/d/a.mp4', file_size: 1234 });
  const [row] = db.getOfflineStash(5);
  expect(row).toMatchObject({ status: 'downloaded', file_size: 1234 });
});

test('clearOfflineStash removes rows and returns file paths', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  db.updateOfflineStashItem(5, 'a', { status: 'downloaded', file_path: '/d/a.mp4', file_size: 1 });
  const paths = db.clearOfflineStash(5);
  expect(paths).toEqual(['/d/a.mp4']);
  expect(db.getOfflineStash(5)).toEqual([]);
});

test('getOfflineStash includes video_status', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  const [row] = db.getOfflineStash(5);
  expect(row.video_status).toBe('approved');
});

test('isVideoOfflineApproved returns true for a downloaded stash row with an approved video', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  db.updateOfflineStashItem(5, 'a', { status: 'downloaded', file_path: '/d/a.mp4', file_size: 1 });
  expect(db.isVideoOfflineApproved('a')).toBe(true);
});

test('isVideoOfflineApproved returns false when the video has since been rejected', () => {
  seedProfile(db, { id: 5, name: 'Emery' });
  seedVideo(db, { video_id: 'a', channel_id: 'c1', title: 'A', duration_seconds: 600, status: 'rejected' });
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  db.updateOfflineStashItem(5, 'a', { status: 'downloaded', file_path: '/d/a.mp4', file_size: 1 });
  expect(db.isVideoOfflineApproved('a')).toBe(false);
});

test('isVideoOfflineApproved returns false when the stash row is still pending (not downloaded)', () => {
  seed();
  db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
  expect(db.isVideoOfflineApproved('a')).toBe(false);
});

test('isVideoOfflineApproved returns false when there is no stash row at all', () => {
  seed();
  expect(db.isVideoOfflineApproved('a')).toBe(false);
});

describe('offline flags', () => {
  test('add/get/remove flags are idempotent and profile-scoped', () => {
    seed();
    seedProfile(db, { id: 6, name: 'Weston' });
    db.addOfflineFlag(5, 'a');
    db.addOfflineFlag(5, 'a'); // idempotent
    db.addOfflineFlag(5, 'b');
    db.addOfflineFlag(6, 'a');
    expect(db.getOfflineFlagVideoIds(5).sort()).toEqual(['a', 'b']);
    expect(db.getOfflineFlagVideoIds(6)).toEqual(['a']);
    db.removeOfflineFlag(5, 'a');
    expect(db.getOfflineFlagVideoIds(5)).toEqual(['b']);
  });

  test('getOfflineFlags joins video metadata + stash status', () => {
    seed();
    db.addOfflineFlag(5, 'a');
    db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'x', position: 0, duration_seconds: 600 }]);
    db.updateOfflineStashItem(5, 'a', { status: 'downloaded', file_path: '/d/a.mp4', file_size: 1 });
    const [row] = db.getOfflineFlags(5);
    expect(row).toMatchObject({ video_id: 'a', title: 'A', video_status: 'approved', stash_status: 'downloaded' });
  });

  test('appendOfflineStashItem adds at the end without wiping existing rows', () => {
    seed();
    db.replaceOfflineStash(5, [{ video_id: 'a', reason: 'auto', position: 0, duration_seconds: 600 }]);
    db.appendOfflineStashItem(5, { video_id: 'b', reason: 'flagged', duration_seconds: 300 });
    const stash = db.getOfflineStash(5);
    expect(stash.map(s => s.video_id)).toEqual(['a', 'b']);
    expect(stash.find(s => s.video_id === 'b').reason).toBe('flagged');
    // appending an existing video is a no-op (doesn't duplicate or reset it)
    db.appendOfflineStashItem(5, { video_id: 'a', reason: 'flagged', duration_seconds: 600 });
    expect(db.getOfflineStash(5).filter(s => s.video_id === 'a').length).toBe(1);
    expect(db.getOfflineStash(5).find(s => s.video_id === 'a').reason).toBe('auto');
  });
});
