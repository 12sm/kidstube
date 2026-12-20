// The real /api/feed and /api/channel routes with a taper plan in place.
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const reviewGate = require('../src/reviewGate');

let db, app, server, base;
beforeAll(async () => {
  db = setupTestDb();
  reviewGate.ensureSchema(db);
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(r => server.close(r)); teardownTestDb(db); });

test('feed holds the taper share; channel page hides videos rejected for the kid', async () => {
  seedProfile(db, { id: 6, name: 'Emery' });
  const d = db.getDb();
  for (const ch of ['T1', 'T2', 'N1', 'N2', 'N3', 'N4', 'N5']) {
    d.prepare('INSERT INTO channels (channel_id, profile_id, channel_name, whitelisted) VALUES (?, 6, ?, 1)').run(ch, ch);
    for (let i = 0; i < 6; i++) seedVideo(db, { video_id: `${ch}-${i}`, channel_id: ch });
  }
  const today = new Date().toISOString().slice(0, 10);
  d.prepare('INSERT INTO taper_plans VALUES (6, ?, 14, 0.5, 0.15)').run(today);
  d.prepare("INSERT INTO taper_channels VALUES (6, 'T1'), (6, 'T2')").run();

  const res = await fetch(`${base}/api/feed/6?limit=10`);
  expect(res.status).toBe(200);
  const { videos } = await res.json();
  expect(videos.length).toBe(10);
  expect(videos.filter(v => v.channel_id.startsWith('T')).length).toBe(5);

  d.prepare(`INSERT INTO video_reviews (video_id, profile_id, verdict, reason) VALUES ('N1-0', 6, 'rejected', 'x')`).run();
  const ch = await (await fetch(`${base}/api/channel/N1?profile_id=6&limit=20`)).json();
  expect(ch.videos.map(v => v.video_id)).not.toContain('N1-0');
  expect(ch.videos.length).toBe(5);
  expect(ch.has_more).toBe(false);
});
