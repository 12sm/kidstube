// backend/tests/channelCooldown.test.js
// Channel variety limit: at most N videos from one channel in a rolling window
// of W hours per kid (defaults 3 in 2h). Only 2+ minute watches count; the
// channel opens when the oldest of the last N counted watches ages out.
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'parent-pass-123';
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
jest.mock('../src/history-scraper', () => ({
  scrapeWatchHistory: jest.fn(async () => []),
  readWatchHistory: jest.fn(async () => ({ state: 'no_session', videoIds: [], error: null })),
}));

const jwt = require('jsonwebtoken');
const youtube = require('../src/youtube');
const reviewGate = require('../src/reviewGate');
const cooldown = require('../src/channelCooldown');
const { selectOfflineVideos } = require('../src/offlineSelect');

const H = 60 * 60 * 1000;
const M = 60 * 1000;

let db, app, server, base;
const realFetch = global.fetch;
const blockNetwork = () => jest.spyOn(global, 'fetch').mockImplementation((url, opts) =>
  String(url).startsWith(base) ? realFetch(url, opts) : Promise.reject(new Error(`network blocked in test: ${url}`)));

beforeAll(async () => {
  db = setupTestDb();
  reviewGate.ensureSchema(db);
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  blockNetwork();
});
afterAll(async () => {
  jest.restoreAllMocks();
  await new Promise(r => server.close(r));
});
afterEach(() => {
  jest.restoreAllMocks();
  blockNetwork();
  cooldown.clearPasses();
  db.getDb().prepare('DELETE FROM video_reviews').run();
  teardownTestDb(db);
});

const adminCookie = () => `admin_token=${jwt.sign({ admin: true }, process.env.JWT_SECRET || 'fallback_secret')}`;
const get = (path, headers = {}) => fetch(base + path, { headers });
const send = (method, path, body, headers = {}) => fetch(base + path, {
  method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (7, 'Michael', 'adult')").run();
}
// Channel `ch` with `n` approved videos ch-0..ch-(n-1), whitelisted for both kids,
// each approved for both kids by the review gate (so no LLM call).
function seedChannel(ch, n = 4, duration = 600) {
  for (const p of [5, 6]) {
    db.upsertChannel({ channel_id: ch, profile_id: p, channel_name: `Chan ${ch}`, thumbnail_url: null, whitelisted: 1 });
  }
  for (let i = 0; i < n; i++) {
    const id = `${ch}-${i}`;
    seedVideo(db, { video_id: id, channel_id: ch, channel_name: `Chan ${ch}`, title: `${ch} video ${i}`, duration_seconds: duration });
    for (const p of [5, 6]) reviewGate.saveVerdict(db, { videoId: id, profileId: p, verdict: 'approved' });
  }
}
// A counted watch at time t (skips the threshold logic).
function logWatch(profileId, videoId, t) {
  const v = db.getVideoById(videoId);
  db.getDb().prepare('INSERT INTO channel_watch_log (profile_id, video_id, channel_id, counted_at) VALUES (?,?,?,?)')
    .run(profileId, videoId, v.channel_id, t);
}
function lockChannel(profileId, ch, now = Date.now()) {
  for (let i = 0; i < 3; i++) logWatch(profileId, `${ch}-${i}`, now - (30 - i * 10) * M);
}

describe('settings', () => {
  test('defaults: on, 3 videos, 2 hours, for each kid', () => {
    seedFamily();
    expect(cooldown.getSettings(db, 6)).toEqual({ enabled: true, max_videos: 3, window_hours: 2 });
    expect(cooldown.getSettings(db, 5)).toEqual({ enabled: true, max_videos: 3, window_hours: 2 });
  });

  test('migration seeds a row for every kid profile, none for grown-ups', () => {
    seedFamily();
    db.getDb().prepare("DELETE FROM migrations WHERE key = 'channel_limit_defaults_v1'").run();
    db.migrate();
    const rows = db.getDb().prepare('SELECT * FROM channel_limit_settings ORDER BY profile_id').all();
    expect(rows.map(r => [r.profile_id, r.enabled, r.max_videos, r.window_hours])).toEqual([[5, 1, 3, 2], [6, 1, 3, 2]]);
    db.migrate(); // idempotent
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM channel_limit_settings').get().n).toBe(2);
  });

  test('per kid: changing one kid leaves the other alone', () => {
    seedFamily();
    cooldown.saveSettings(db, 6, { max_videos: 2, window_hours: 1.5 });
    expect(cooldown.getSettings(db, 6)).toEqual({ enabled: true, max_videos: 2, window_hours: 1.5 });
    expect(cooldown.getSettings(db, 5)).toEqual({ enabled: true, max_videos: 3, window_hours: 2 });
  });

  test('rejects bad values', () => {
    seedFamily();
    expect(() => cooldown.saveSettings(db, 6, { max_videos: 0 })).toThrow();
    expect(() => cooldown.saveSettings(db, 6, { max_videos: 2.5 })).toThrow();
    expect(() => cooldown.saveSettings(db, 6, { window_hours: 0 })).toThrow();
    expect(() => cooldown.saveSettings(db, 6, { window_hours: 48 })).toThrow();
    expect(() => cooldown.saveSettings(db, 6, { enabled: 'yes' })).toThrow();
  });

  test('a lower limit locks sooner; off never locks', () => {
    seedFamily(); seedChannel('a');
    const now = Date.now();
    logWatch(6, 'a-0', now - 20 * M);
    logWatch(6, 'a-1', now - 10 * M);
    expect(cooldown.lockedChannels(db, 6, now).has('a')).toBe(false);
    cooldown.saveSettings(db, 6, { max_videos: 2 });
    expect(cooldown.lockedChannels(db, 6, now).has('a')).toBe(true);
    cooldown.saveSettings(db, 6, { enabled: false });
    logWatch(6, 'a-2', now - 5 * M);
    expect(cooldown.lockedChannels(db, 6, now).size).toBe(0);
    expect(cooldown.getSettings(db, 6).max_videos).toBe(2); // kept for when it's turned back on
  });

  test('admin API: list kids only, save, off switch, grown-ups refused', async () => {
    seedFamily();
    expect((await get('/api/admin/channel-limits')).status).toBe(401);
    const list = await (await get('/api/admin/channel-limits', { Cookie: adminCookie() })).json();
    expect(list.limits.map(l => [l.profile_id, l.name, l.enabled, l.max_videos, l.window_hours]))
      .toEqual([[5, 'Weston', true, 3, 2], [6, 'Emery', true, 3, 2]]);

    let r = await send('PUT', '/api/admin/channel-limits/6', { max_videos: 4, window_hours: 3 }, { Cookie: adminCookie() });
    expect(r.status).toBe(200);
    expect((await r.json()).settings).toEqual({ enabled: true, max_videos: 4, window_hours: 3 });
    r = await send('PUT', '/api/admin/channel-limits/6', { enabled: false }, { Cookie: adminCookie() });
    expect((await r.json()).settings.enabled).toBe(false);
    r = await send('PUT', '/api/admin/channel-limits/6', { max_videos: 99 }, { Cookie: adminCookie() });
    expect(r.status).toBe(400);
    r = await send('PUT', '/api/admin/channel-limits/7', { max_videos: 2 }, { Cookie: adminCookie() });
    expect(r.status).toBe(400);
  });
});

describe('counting only real watches (2+ minutes)', () => {
  test('counts once when progress crosses 2 minutes, not before', () => {
    seedFamily(); seedChannel('a');
    const now = Date.now();
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 0, progress: 60, now })).toBe(false);
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 60, progress: 119, now })).toBe(false);
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 119, progress: 134, now })).toBe(true);
    // Later heartbeats in the same play don't count again.
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 134, progress: 300, now })).toBe(false);
    // Scrubbing back under 2:00 and over again in the same sitting doesn't either.
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 30, progress: 125, now: now + 2 * M })).toBe(false);
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM channel_watch_log').get().n).toBe(1);
  });

  test('re-watching from the start later counts again', () => {
    seedFamily(); seedChannel('a');
    const now = Date.now();
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 100, progress: 130, now })).toBe(true);
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 'a-0', prevProgress: 20, progress: 130, now: now + 20 * M })).toBe(true);
  });

  test('a video shorter than 2 minutes counts when nearly finished', () => {
    seedFamily(); seedChannel('s', 1, 60);
    expect(cooldown.countThreshold(60)).toBe(54);
    expect(cooldown.countThreshold(600)).toBe(120);
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 's-0', prevProgress: 30, progress: 45, duration: 60 })).toBe(false);
    expect(cooldown.recordProgress(db, { profileId: 6, videoId: 's-0', prevProgress: 45, progress: 58, duration: 60 })).toBe(true);
  });

  test('grown-ups are never counted', () => {
    seedFamily(); seedChannel('a');
    expect(cooldown.recordProgress(db, { profileId: 7, videoId: 'a-0', prevProgress: 0, progress: 200 })).toBe(false);
  });

  test('the watch-history route feeds the counter', async () => {
    seedFamily(); seedChannel('a');
    const post = (progress) => send('POST', '/api/watch-history', { profile_id: 6, video_id: 'a-0', progress_seconds: progress, duration_seconds: 600 });
    await post(30); await post(90);
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM channel_watch_log').get().n).toBe(0);
    await post(125); await post(140);
    const rows = db.getDb().prepare('SELECT * FROM channel_watch_log').all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ profile_id: 6, video_id: 'a-0', channel_id: 'a' });
  });

  test('bailing before 2 minutes on three videos does not lock the channel', async () => {
    seedFamily(); seedChannel('a');
    for (let i = 0; i < 3; i++) {
      await send('POST', '/api/watch-history', { profile_id: 6, video_id: `a-${i}`, progress_seconds: 100, duration_seconds: 600 });
    }
    expect(cooldown.lockedChannels(db, 6).size).toBe(0);
  });
});

describe('unlock time math', () => {
  test('unlock = oldest of the last N counted watches + W', () => {
    const now = 10 * H;
    expect(cooldown.unlockAt([now - 90 * M, now - 60 * M], 3, 2, now)).toBeNull();
    expect(cooldown.unlockAt([now - 90 * M, now - 60 * M, now - 5 * M], 3, 2, now)).toBe(now - 90 * M + 2 * H);
    // Four in the window: the oldest of the LAST three decides.
    expect(cooldown.unlockAt([now - 100 * M, now - 90 * M, now - 60 * M, now - 5 * M], 3, 2, now)).toBe(now - 90 * M + 2 * H);
    // Watches outside the window don't count.
    expect(cooldown.unlockAt([now - 3 * H, now - 60 * M, now - 5 * M], 3, 2, now)).toBeNull();
  });

  test('locked until exactly then, open right after', () => {
    seedFamily(); seedChannel('a');
    const t0 = Date.now();
    logWatch(6, 'a-0', t0);
    logWatch(6, 'a-1', t0 + 20 * M);
    logWatch(6, 'a-2', t0 + 40 * M);
    const lock = cooldown.lockedChannels(db, 6, t0 + 41 * M).get('a');
    expect(lock).toEqual({ unlock_at: t0 + 2 * H, count: 3, max_videos: 3, window_hours: 2 });
    expect(cooldown.lockedChannels(db, 6, t0 + 2 * H - 1).has('a')).toBe(true);
    expect(cooldown.lockedChannels(db, 6, t0 + 2 * H).has('a')).toBe(false);
  });

  test('one kid hitting the limit does not lock the other', () => {
    seedFamily(); seedChannel('a');
    lockChannel(6, 'a');
    expect(cooldown.lockedChannels(db, 6).has('a')).toBe(true);
    expect(cooldown.lockedChannels(db, 5).has('a')).toBe(false);
  });

  test('grown-ups are exempt', () => {
    seedFamily(); seedChannel('a');
    lockChannel(7, 'a');
    expect(cooldown.getSettings(db, 7)).toBeNull();
    expect(cooldown.lockedChannels(db, 7).size).toBe(0);
  });
});

describe('play gate', () => {
  test('a locked channel comes back as channel_cooldown with unlock time and suggestions from other channels', async () => {
    seedFamily(); seedChannel('a'); seedChannel('b', 3); seedChannel('c', 2); seedChannel('d', 2);
    const now = Date.now();
    lockChannel(6, 'a', now);
    lockChannel(6, 'b', now); // b is locked too: never suggested
    const r = await (await get('/api/playable/a-3?profile_id=6')).json();
    expect(r.playable).toBe(false);
    expect(r.reason).toBe('channel_cooldown');
    const unlock = Date.parse(r.unlock_at);
    expect(unlock).toBeGreaterThan(now);
    expect(Math.abs(unlock - (now - 30 * M + 2 * H))).toBeLessThan(2000);
    expect(r.notice).toBe(cooldown.KID_NOTICE);
    expect(r.cooldown).toMatchObject({ channel_name: 'Chan a', unlock_at: r.unlock_at });
    expect(r.suggestions.length).toBeGreaterThanOrEqual(2);
    expect(r.suggestions.length).toBeLessThanOrEqual(3);
    for (const s of r.suggestions) expect(['c', 'd']).toContain(s.channel_id);
    expect(r.suggestion).toEqual(r.suggestions[0]);
    expect(r.blocked).toMatchObject({ video_id: 'a-3', channel_name: 'Chan a' });
  });

  test('other channels, the other kid and grown-ups still play', async () => {
    seedFamily(); seedChannel('a'); seedChannel('c', 2);
    lockChannel(6, 'a');
    expect(await (await get('/api/playable/c-0?profile_id=6')).json()).toEqual({ playable: true });
    expect(await (await get('/api/playable/a-3?profile_id=5')).json()).toEqual({ playable: true });
    lockChannel(7, 'a');
    expect(await (await get('/api/playable/a-3?profile_id=7')).json()).toEqual({ playable: true });
  });

  test('with the limit off, a "locked" channel plays', async () => {
    seedFamily(); seedChannel('a');
    lockChannel(6, 'a');
    cooldown.saveSettings(db, 6, { enabled: false });
    expect(await (await get('/api/playable/a-3?profile_id=6')).json()).toEqual({ playable: true });
  });

  test('a safety block still wins over the cooldown', async () => {
    seedFamily(); seedChannel('a');
    lockChannel(6, 'a');
    reviewGate.saveVerdict(db, { videoId: 'a-3', profileId: 6, verdict: 'rejected', reason: 'scary' });
    const r = await (await get('/api/playable/a-3?profile_id=6')).json();
    expect(r.reason).toBe('rejected');
  });

  test('blocked-video suggestions never come from a locked channel either', () => {
    seedFamily(); seedChannel('a'); seedChannel('c', 2);
    lockChannel(6, 'a');
    reviewGate.saveVerdict(db, { videoId: 'a-3', profileId: 6, verdict: 'rejected', reason: 'scary' });
    for (let i = 0; i < 10; i++) {
      const s = reviewGate.findSuggestion(db, 'a-3', 6);
      expect(s && s.channel_id).toBe('c');
    }
  });

  test('parent passcode lets it play once, then the cooldown is back', async () => {
    seedFamily(); seedChannel('a'); seedChannel('c', 2);
    lockChannel(6, 'a');
    let r = await send('POST', '/api/parent/play-once/a-3', { profile_id: 6, passcode: 'wrong' });
    expect(r.status).toBe(401);
    expect((await (await get('/api/playable/a-3?profile_id=6')).json()).reason).toBe('channel_cooldown');

    const unlock = await (await send('POST', '/api/parent/unlock/a-3', { profile_id: 6, passcode: process.env.ADMIN_PASSWORD })).json();
    expect(unlock.cooldown).toMatchObject({ channel_name: 'Chan a', count: 3, max_videos: 3, window_hours: 2 });

    r = await send('POST', '/api/parent/play-once/a-3', { profile_id: 6, passcode: process.env.ADMIN_PASSWORD });
    expect(r.status).toBe(200);
    expect(await (await get('/api/playable/a-3?profile_id=6')).json()).toEqual({ playable: true });
    expect((await (await get('/api/playable/a-3?profile_id=6')).json()).reason).toBe('channel_cooldown');
    // The pass was for that video only.
    cooldown.grantPass(6, 'a-3');
    expect((await (await get('/api/playable/a-2?profile_id=6')).json()).reason).toBe('channel_cooldown');
  });
});

describe('locked channels leave the feed, up next and offline picks', () => {
  test('home feed drops locked channels', async () => {
    seedFamily(); seedChannel('a', 6); seedChannel('c', 6);
    lockChannel(6, 'a');
    const feed6 = await (await get('/api/feed/6?limit=10')).json();
    expect(feed6.videos.length).toBeGreaterThan(0);
    expect(feed6.videos.some(v => v.channel_id === 'a')).toBe(false);
    const feed5 = await (await get('/api/feed/5?limit=10')).json();
    expect(feed5.videos.some(v => v.channel_id === 'a')).toBe(true);
  });

  test('related / up next drops locked channels', async () => {
    seedFamily(); seedChannel('a', 6); seedChannel('c', 6);
    lockChannel(6, 'a');
    const rel = await (await get('/api/related/c-0?profile_id=6')).json();
    expect(rel.videos.length).toBeGreaterThan(0);
    expect(rel.videos.some(v => v.channel_id === 'a')).toBe(false);
    const rel5 = await (await get('/api/related/c-0?profile_id=5')).json();
    expect(rel5.videos.some(v => v.channel_id === 'a')).toBe(true);
  });

  test('offline picks skip locked channels', () => {
    seedFamily(); seedChannel('a', 6); seedChannel('c', 6);
    for (let i = 0; i < 6; i++) db.upsertWatchHistory(6, `a-${i}`, 300, 600);
    lockChannel(6, 'a');
    const picks = selectOfflineVideos(6, { targetMinutes: 60 });
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.some(p => p.channel_id === 'a')).toBe(false);
    expect(selectOfflineVideos(5, { targetMinutes: 60 }).some(p => p.channel_id === 'a')).toBe(true);
  });
});

describe('search', () => {
  test('keeps locked channels listed, marked with when they open', async () => {
    seedFamily(); seedChannel('a'); seedChannel('c', 2);
    jest.spyOn(youtube, 'searchVideos').mockResolvedValue([]);
    lockChannel(6, 'a');
    const res = await (await get('/api/search?q=video&profile_id=6')).json();
    const a = res.results.filter(v => v.channel_id === 'a');
    const c = res.results.filter(v => v.channel_id === 'c');
    expect(a.length).toBe(4);
    expect(c.length).toBe(2);
    for (const v of a) expect(Date.parse(v.locked_until)).toBeGreaterThan(Date.now());
    for (const v of c) expect(v.locked_until).toBeUndefined();
  });
});

describe('per-channel overrides (1 watch per 1 hour on chosen channels)', () => {
  // Channel `s` is restricted for Emery (6); `a` keeps the default 3 per 2h.
  const restrict = (profileId = 6, ch = 's', o = { max_videos: 1, window_hours: 1, feed_cap: 1 }) =>
    cooldown.saveOverride(db, profileId, ch, o);

  test('migration seeds the four channels for profile 6 once, only when profile 6 is a kid', () => {
    const rows = () => db.getDb().prepare('SELECT * FROM channel_limit_overrides ORDER BY channel_id').all();
    db.getDb().prepare("DELETE FROM migrations WHERE key = 'channel_limit_overrides_emery_v1'").run();
    db.migrate(); // no profile 6 here: nothing seeded, but marked done
    expect(rows()).toEqual([]);
    seedFamily();
    db.migrate();
    expect(rows()).toEqual([]); // already ran; not re-seeded for later profiles

    db.getDb().prepare("DELETE FROM migrations WHERE key = 'channel_limit_overrides_emery_v1'").run();
    db.migrate();
    expect(rows().map(r => [r.profile_id, r.channel_id, r.max_videos, r.window_hours, r.feed_cap])).toEqual([
      [6, 'UC8tCJ55XS8ClDQmfDZogYPQ', 1, 1, 1],
      [6, 'UCGgK-ff3W-B8IbQ0KyHSpLA', 1, 1, 1],
      [6, 'UClQ3NafOy_42dJ0toK3QUKw', 1, 1, 1],
      [6, 'UCwVg9btOceLQuNCdoQk9CXg', 1, 1, 1],
    ]);
    // A row removed in Admin stays removed across restarts.
    cooldown.deleteOverride(db, 6, 'UClQ3NafOy_42dJ0toK3QUKw');
    db.migrate();
    expect(rows()).toHaveLength(3);
    // Weston (5) got nothing.
    expect(cooldown.listOverrides(db, 5)).toEqual([]);
  });

  test('one counted watch locks the channel for an hour; other channels keep 3 per 2h', () => {
    seedFamily(); seedChannel('s'); seedChannel('a');
    restrict();
    const t0 = Date.now();
    logWatch(6, 's-0', t0);
    logWatch(6, 'a-0', t0);
    const lock = cooldown.lockedChannels(db, 6, t0 + 5 * M);
    expect(lock.get('s')).toEqual({ unlock_at: t0 + 1 * H, count: 1, max_videos: 1, window_hours: 1 });
    expect(lock.has('a')).toBe(false);
    expect(cooldown.lockedChannels(db, 6, t0 + 1 * H - 1).has('s')).toBe(true);
    expect(cooldown.lockedChannels(db, 6, t0 + 1 * H).has('s')).toBe(false);
  });

  test('default channels still need 3 watches in 2h even when the override window is shorter', () => {
    seedFamily(); seedChannel('s'); seedChannel('a');
    restrict();
    const t0 = Date.now();
    logWatch(6, 'a-0', t0 - 100 * M);   // outside the override's 1h, inside the default 2h
    logWatch(6, 'a-1', t0 - 90 * M);
    logWatch(6, 'a-2', t0 - 80 * M);
    expect(cooldown.lockedChannels(db, 6, t0).get('a')).toMatchObject({ unlock_at: t0 - 100 * M + 2 * H, count: 3, max_videos: 3, window_hours: 2 });
  });

  test('a longer override window works too (2 per 4h) and counts only its own window', () => {
    seedFamily(); seedChannel('s');
    restrict(6, 's', { max_videos: 2, window_hours: 4, feed_cap: null });
    const t0 = Date.now();
    logWatch(6, 's-0', t0 - 3 * H);
    logWatch(6, 's-1', t0 - 10 * M);
    expect(cooldown.lockedChannels(db, 6, t0).get('s')).toEqual({ unlock_at: t0 - 3 * H + 4 * H, count: 2, max_videos: 2, window_hours: 4 });
  });

  test('a watch 90 minutes ago does not lock an override channel (outside its 1h window)', () => {
    seedFamily(); seedChannel('s');
    restrict();
    const t0 = Date.now();
    logWatch(6, 's-0', t0 - 90 * M);
    expect(cooldown.lockedChannels(db, 6, t0).has('s')).toBe(false);
  });

  test('other kid, grown-ups and the off switch are unaffected', () => {
    seedFamily(); seedChannel('s');
    restrict();
    logWatch(6, 's-0', Date.now() - 10 * M);
    logWatch(5, 's-0', Date.now() - 10 * M);
    expect(cooldown.lockedChannels(db, 6).has('s')).toBe(true);
    expect(cooldown.lockedChannels(db, 5).has('s')).toBe(false); // Weston has no override
    expect(() => cooldown.saveOverride(db, 7, 's', {})).toThrow(/kid profiles/);
    cooldown.saveSettings(db, 6, { enabled: false });
    expect(cooldown.lockedChannels(db, 6).size).toBe(0);
    expect(cooldown.feedRestrictions(db, 6)).toBeNull();
  });

  test('/api/playable: locked screen carries the override unlock time; picks come from other channels', async () => {
    seedFamily(); seedChannel('s'); seedChannel('a'); seedChannel('c', 2);
    restrict(6, 's', { max_videos: 1, window_hours: 1, feed_cap: null });
    const now = Date.now();
    logWatch(6, 's-0', now - 20 * M);
    const r = await (await get('/api/playable/s-1?profile_id=6')).json();
    expect(r).toMatchObject({ playable: false, reason: 'channel_cooldown' });
    expect(Math.abs(Date.parse(r.unlock_at) - (now - 20 * M + 1 * H))).toBeLessThan(2000);
    for (const s of r.suggestions) expect(s.channel_id).not.toBe('s');
    expect(r.suggestions.length).toBeGreaterThan(0);
    // Same single watch on a default channel does not lock it.
    logWatch(6, 'a-0', now - 20 * M);
    expect(await (await get('/api/playable/a-1?profile_id=6')).json()).toEqual({ playable: true });
    // Weston plays the restricted channel.
    expect(await (await get('/api/playable/s-1?profile_id=5')).json()).toEqual({ playable: true });
  });

  test('parent unlock screen reports the override numbers', async () => {
    seedFamily(); seedChannel('s');
    restrict(6, 's', { max_videos: 1, window_hours: 1, feed_cap: null });
    logWatch(6, 's-0', Date.now() - 10 * M);
    const unlock = await (await send('POST', '/api/parent/unlock/s-1', { profile_id: 6, passcode: process.env.ADMIN_PASSWORD })).json();
    expect(unlock.cooldown).toMatchObject({ count: 1, max_videos: 1, window_hours: 1 });
    expect(unlock.reason).toMatch(/last 1 hours \(limit 1\)/);
  });

  test('search still lists the channel, marked locked until the override unlock time', async () => {
    seedFamily(); seedChannel('s'); seedChannel('c', 2);
    restrict(6, 's', { max_videos: 1, window_hours: 1, feed_cap: 1 });
    jest.spyOn(youtube, 'searchVideos').mockResolvedValue([]);
    const now = Date.now();
    logWatch(6, 's-0', now - 10 * M);
    const res = await (await get('/api/search?q=video&profile_id=6')).json();
    const sv = res.results.filter(v => v.channel_id === 's');
    expect(sv.length).toBe(4);
    for (const v of sv) expect(Math.abs(Date.parse(v.locked_until) - (now - 10 * M + 1 * H))).toBeLessThan(2000);
  });

  test('admin API: list, add (defaults from the kid), edit, bad values, remove; Weston untouched', async () => {
    seedFamily(); seedChannel('s');
    const cookie = { Cookie: adminCookie() };
    const url = '/api/admin/channel-limits/6/overrides/UCabcdefghijklmnopqrstuv';
    expect((await send('PUT', url, {})).status).toBe(401);
    let r = await send('PUT', url, {}, cookie);
    expect(r.status).toBe(200);
    expect((await r.json()).override).toEqual({ channel_id: 'UCabcdefghijklmnopqrstuv', max_videos: 3, window_hours: 2, feed_cap: null });
    r = await send('PUT', url, { max_videos: 1, window_hours: 1, feed_cap: 0 }, cookie);
    expect((await r.json()).override).toMatchObject({ max_videos: 1, window_hours: 1, feed_cap: 0 });
    r = await send('PUT', url, { feed_cap: '' }, cookie); // blank clears the feed cap, keeps the rest
    expect((await r.json()).override).toMatchObject({ max_videos: 1, window_hours: 1, feed_cap: null });
    for (const bad of [{ max_videos: 0 }, { window_hours: 99 }, { feed_cap: -1 }, { feed_cap: 1.5 }]) {
      expect((await send('PUT', url, bad, cookie)).status).toBe(400);
    }
    expect((await send('PUT', '/api/admin/channel-limits/6/overrides/bad%20id!', {}, cookie)).status).toBe(400);
    expect((await send('PUT', '/api/admin/channel-limits/7/overrides/s', {}, cookie)).status).toBe(400);

    const list = await (await get('/api/admin/channel-limits', cookie)).json();
    expect(list.limits.find(l => l.profile_id === 6).overrides).toHaveLength(1);
    expect(list.limits.find(l => l.profile_id === 5).overrides).toEqual([]);

    r = await fetch(base + url, { method: 'DELETE', headers: cookie });
    expect((await r.json()).removed).toBe(true);
    expect(cooldown.listOverrides(db, 6)).toEqual([]);
    expect((await fetch(base + url, { method: 'DELETE' })).status).toBe(401);
  });
});

describe('feed_cap: thinning restricted channels out of the feed and up next', () => {
  const countSet = (videos, set) => videos.filter(v => set.includes(v.channel_id)).length;

  test('capRestricted keeps the first N from the restricted set, in order, and drops feed_cap 0 entirely', () => {
    seedFamily();
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 's2', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 'gone', { feed_cap: 0 });
    cooldown.saveOverride(db, 6, 'nocap', { feed_cap: null });
    const vids = ['x', 's1', 'gone', 's2', 'nocap', 's1', 'y'].map((c, i) => ({ video_id: `v${i}`, channel_id: c }));
    expect(cooldown.capRestricted(db, 6, vids).map(v => v.video_id)).toEqual(['v0', 'v1', 'v4', 'v6']);
    // Weston (no overrides) and grown-ups get the list back untouched.
    expect(cooldown.capRestricted(db, 5, vids)).toBe(vids);
    expect(cooldown.capRestricted(db, 7, vids)).toBe(vids);
    // Raising the cap lets more through, with no code change.
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 2 });
    cooldown.saveOverride(db, 6, 's2', { feed_cap: 2 });
    expect(cooldown.capRestricted(db, 6, vids).map(v => v.video_id)).toEqual(['v0', 'v1', 'v3', 'v4', 'v6']);
  });

  test('home feed shows at most 1 restricted video per load for Emery; Weston sees them all', async () => {
    seedFamily(); seedChannel('s1', 6); seedChannel('s2', 6); seedChannel('c', 8);
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 's2', { feed_cap: 1 });
    const f6 = await (await get('/api/feed/6?limit=20')).json();
    expect(countSet(f6.videos, ['s1', 's2'])).toBeLessThanOrEqual(1);
    expect(countSet(f6.videos, ['c'])).toBeGreaterThan(0);
    const f5 = await (await get('/api/feed/5?limit=20')).json();
    expect(countSet(f5.videos, ['s1', 's2'])).toBeGreaterThan(1);
  });

  test('feed_cap 0 removes the channel from Emery feed and up next but not Weston', async () => {
    seedFamily(); seedChannel('s1', 6); seedChannel('c', 8);
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 0 });
    const f6 = await (await get('/api/feed/6?limit=20')).json();
    expect(countSet(f6.videos, ['s1'])).toBe(0);
    const rel6 = await (await get('/api/related/c-0?profile_id=6')).json();
    expect(countSet(rel6.videos, ['s1'])).toBe(0);
    expect(countSet((await (await get('/api/feed/5?limit=20')).json()).videos, ['s1'])).toBeGreaterThan(0);
  });

  test('up next shows at most 1 restricted video for Emery', async () => {
    seedFamily(); seedChannel('s1', 6); seedChannel('s2', 6); seedChannel('c', 8);
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 's2', { feed_cap: 1 });
    const rel6 = await (await get('/api/related/c-0?profile_id=6')).json();
    expect(rel6.videos.length).toBeGreaterThan(0);
    expect(countSet(rel6.videos, ['s1', 's2'])).toBeLessThanOrEqual(1);
    const rel5 = await (await get('/api/related/c-0?profile_id=5')).json();
    expect(countSet(rel5.videos, ['s1', 's2'])).toBeGreaterThan(1);
  });

  test('a locked restricted channel still drops out of the feed as before', async () => {
    seedFamily(); seedChannel('s1', 6); seedChannel('c', 8);
    cooldown.saveOverride(db, 6, 's1', { max_videos: 1, window_hours: 1, feed_cap: 1 });
    logWatch(6, 's1-0', Date.now() - 10 * M);
    expect(countSet((await (await get('/api/feed/6?limit=20')).json()).videos, ['s1'])).toBe(0);
  });

  test('lock-screen picks skip feed_cap 0 channels and take at most the cap from the set', () => {
    seedFamily(); seedChannel('a'); seedChannel('s1', 3); seedChannel('s2', 3); seedChannel('gone', 3); seedChannel('c', 2);
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 's2', { feed_cap: 1 });
    cooldown.saveOverride(db, 6, 'gone', { feed_cap: 0 });
    for (let i = 0; i < 15; i++) {
      const picks = reviewGate.findSuggestions(db, 'a-0', 6, { limit: 4 });
      expect(picks.some(p => p.channel_id === 'gone')).toBe(false);
      expect(picks.filter(p => ['s1', 's2'].includes(p.channel_id)).length).toBeLessThanOrEqual(1);
    }
  });

  test('search is not thinned: restricted channels still show up', async () => {
    seedFamily(); seedChannel('s1', 3); seedChannel('c', 2);
    cooldown.saveOverride(db, 6, 's1', { feed_cap: 0 });
    jest.spyOn(youtube, 'searchVideos').mockResolvedValue([]);
    const res = await (await get('/api/search?q=video&profile_id=6')).json();
    expect(res.results.filter(v => v.channel_id === 's1').length).toBe(3);
  });
});
