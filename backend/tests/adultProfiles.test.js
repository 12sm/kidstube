// backend/tests/adultProfiles.test.js
// Hidden grown-up profiles: invisible to the kids' app and every kid job; their
// picked channels feed Front Row's Web tab; their plays skip the kid review gate.
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
jest.mock('../src/history-scraper', () => ({
  scrapeWatchHistory: jest.fn(async () => []),
  readWatchHistory: jest.fn(async () => ({ state: 'no_session', videoIds: [], error: null })),
}));

const jwt = require('jsonwebtoken');
const rss = require('../src/rss');
const youtube = require('../src/youtube');
const innertube = require('../src/innertube');
const reviewGate = require('../src/reviewGate');
const adultFeed = require('../src/adultFeed');
const cron = require('../src/cron');

let db, app, server, base;
const realFetch = global.fetch;

beforeAll(async () => {
  db = setupTestDb();
  reviewGate.ensureSchema(db);
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // Nothing in these tests may reach the network (Invidious, YouTube).
  jest.spyOn(global, 'fetch').mockImplementation((url, opts) =>
    String(url).startsWith(base) ? realFetch(url, opts) : Promise.reject(new Error(`network blocked in test: ${url}`)));
});
afterAll(async () => {
  global.fetch.mockRestore();
  await new Promise(r => server.close(r));
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(global, 'fetch').mockImplementation((url, opts) =>
    String(url).startsWith(base) ? realFetch(url, opts) : Promise.reject(new Error(`network blocked in test: ${url}`)));
  adultFeed.clearCache();
  db.getDb().prepare('DELETE FROM video_reviews').run();
  teardownTestDb(db);
});

const adminCookie = () => `admin_token=${jwt.sign({ admin: true }, process.env.JWT_SECRET || 'fallback_secret')}`;
const get = (path, headers = {}) => fetch(base + path, { headers });

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (7, 'Michael', 'adult')").run();
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (8, 'Chelsea', 'adult')").run();
}
function addChannel(profileId, channelId, name, whitelisted = 1) {
  db.upsertChannel({ channel_id: channelId, profile_id: profileId, channel_name: name, thumbnail_url: `https://img/${channelId}`, whitelisted });
}
function rssXml(channelId, entries) {
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">${
    entries.map(([id, title, published]) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><yt:channelId>${channelId}</yt:channelId><title>${title}</title><author><name>RSS ${channelId}</name></author><published>${published}</published><media:group><media:thumbnail url="https://i.ytimg.com/vi/${id}/hq.jpg"/></media:group></entry>`).join('')
  }</feed>`;
}

describe('profile lists', () => {
  test('getProfiles excludes adults', () => {
    seedFamily();
    expect(db.getProfiles().map(p => p.id)).toEqual([5, 6]);
    expect(db.getAdultProfiles().map(p => p.id)).toEqual([7, 8]);
    expect(db.getAllProfiles().map(p => [p.id, p.kind])).toEqual([[5, 'kid'], [6, 'kid'], [7, 'adult'], [8, 'adult']]);
    const made = db.createProfile('Grandma', 'adult');
    expect(made.kind).toBe('adult');
    expect(db.createProfile('Baby').kind).toBe('kid');
    expect(() => db.createProfile('X', 'teen')).toThrow();
  });

  test('migration is idempotent and existing profiles default to kid', () => {
    seedProfile(db, { id: 5, name: 'Weston' });
    db.migrate();
    db.migrate();
    expect(db.getProfile(5).kind).toBe('kid');
  });

  test('public /api/profiles excludes adults', async () => {
    seedFamily();
    const body = await (await get('/api/profiles')).json();
    expect(body.profiles.map(p => p.id)).toEqual([5, 6]);
    const adults = await (await get('/api/adult/profiles')).json();
    expect(adults).toEqual({ profiles: [{ id: 7, name: 'Michael' }, { id: 8, name: 'Chelsea' }] });
  });

  test('admin profiles lists both with kind', async () => {
    seedFamily();
    expect((await get('/api/admin/profiles')).status).toBe(401);
    const body = await (await get('/api/admin/profiles', { cookie: adminCookie() })).json();
    expect(body.profiles).toEqual([
      { id: 5, name: 'Weston', kind: 'kid', google_connected: false },
      { id: 6, name: 'Emery', kind: 'kid', google_connected: false },
      { id: 7, name: 'Michael', kind: 'adult', google_connected: false },
      { id: 8, name: 'Chelsea', kind: 'adult', google_connected: false },
    ]);
    const post = (b) => fetch(base + '/api/admin/profiles', {
      method: 'POST', headers: { cookie: adminCookie(), 'content-type': 'application/json' }, body: JSON.stringify(b),
    });
    expect((await (await post({ name: 'Grandma', kind: 'adult' })).json()).profile.kind).toBe('adult');
    expect((await (await post({ name: 'Baby' })).json()).profile.kind).toBe('kid');
    expect((await post({ name: 'Teen', kind: 'teen' })).status).toBe(400);
  });
});

describe('adult feed', () => {
  test('adult feed merges whitelisted channels newest first', async () => {
    seedFamily();
    addChannel(7, 'UCa', 'Alpha');
    addChannel(7, 'UCb', 'Bravo');
    addChannel(7, 'UCoff', 'Unpicked', 0);
    addChannel(5, 'UCkid', 'Kid channel');
    const feeds = {
      UCa: rssXml('UCa', [['a1', 'A one', '2026-10-20T10:00:00Z'], ['a2', 'A two', '2026-10-22T10:00:00Z']]),
      UCb: rssXml('UCb', [['b1', 'B one', '2026-10-21T10:00:00Z'], ['b2', 'B two', '2026-10-23T10:00:00Z']]),
    };
    const spy = jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => feeds[id] || null);

    const res = await get('/api/adult/feed/7?limit=3');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.channels).toEqual([
      { channel_id: 'UCa', channel_name: 'Alpha', thumbnail_url: 'https://img/UCa', music: false },
      { channel_id: 'UCb', channel_name: 'Bravo', thumbnail_url: 'https://img/UCb', music: false },
    ]);
    expect(body.videos.map(v => v.video_id)).toEqual(['b2', 'a2', 'b1']);
    expect(body.videos[0]).toEqual({
      video_id: 'b2', title: 'B two', channel_id: 'UCb', channel_name: 'Bravo',
      thumbnail_url: 'https://i.ytimg.com/vi/b2/hq.jpg', published_at: '2026-10-23T10:00:00Z', live: false,
    });
    expect(body.lives).toEqual([]); // Invidious unreachable in tests: no lives, feed still fine
    expect(spy.mock.calls.map(c => c[0]).sort()).toEqual(['UCa', 'UCb']);

    // Cached: a second call within 30 minutes fetches nothing.
    await get('/api/adult/feed/7');
    expect(spy).toHaveBeenCalledTimes(2);
    // Never written to the shared videos table (so never reaches a kid).
    expect(db.getVideoById('a1')).toBeFalsy();
  });

  test('adult feed drops Shorts', async () => {
    seedFamily();
    addChannel(7, 'UCs', 'Shorty');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?channel_id=UCs"/>
 <entry>
  <id>yt:video:short00001</id><yt:videoId>short00001</yt:videoId><yt:channelId>UCs</yt:channelId>
  <title>A short</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/short00001"/>
  <author><name>Shorty</name></author><published>2026-10-23T10:00:00+00:00</published>
 </entry>
 <entry>
  <id>yt:video:long000001</id><yt:videoId>long000001</yt:videoId><yt:channelId>UCs</yt:channelId>
  <title>A normal video</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=long000001"/>
  <author><name>Shorty</name></author><published>2026-10-22T10:00:00+00:00</published>
 </entry>
</feed>`;
    const parsed = await rss.parseRssFeed(xml);
    expect(parsed.map(v => [v.video_id, v.is_short])).toEqual([['short00001', true], ['long000001', false]]);
    // An entry with several links (array after mergeAttrs) is still detected.
    const multi = await rss.parseRssFeed(xml.replace('<link rel="alternate" href="https://www.youtube.com/shorts/short00001"/>',
      '<link rel="related" href="https://example.com/x"/><link rel="alternate" href="https://www.youtube.com/shorts/short00001"/>'));
    expect(multi[0].is_short).toBe(true);

    jest.spyOn(rss, 'fetchChannelFeed').mockResolvedValue(xml);
    const body = await (await get('/api/adult/feed/7')).json();
    expect(body.videos.map(v => v.video_id)).toEqual(['long000001']);
  });

  test('adult feed skips a failing channel', async () => {
    seedFamily();
    addChannel(7, 'UCa', 'Alpha');
    addChannel(7, 'UCboom', 'Boom');
    addChannel(7, 'UCnull', 'Null');
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => {
      if (id === 'UCboom') throw new Error('socket hang up');
      if (id === 'UCnull') return null;
      return rssXml('UCa', [['a1', 'A one', '2026-10-20T10:00:00Z']]);
    });
    const body = await (await get('/api/adult/feed/7')).json();
    expect(body.videos.map(v => v.video_id)).toEqual(['a1']);
    expect(body.channels).toHaveLength(3);
  });

  test('adult feed returns what it has by the deadline, at most 6 channels at once', async () => {
    const channels = Array.from({ length: 10 }, (_, i) => ({ channel_id: `UC${i}`, channel_name: `C${i}` }));
    let inFlight = 0, peak = 0;
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => {
      inFlight++; peak = Math.max(peak, inFlight);
      if (id === 'UC9') await new Promise(() => {}); // hangs forever
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return rssXml(id, [[`${id}v`, id, '2026-10-20T10:00:00Z']]);
    });
    const t0 = Date.now();
    const videos = await adultFeed.buildFeed(channels, { deadlineMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(peak).toBeLessThanOrEqual(6);
    expect(videos).toHaveLength(9);
  });

  test('adult feed refuses a kid profile', async () => {
    seedFamily();
    addChannel(5, 'UCkid', 'Kid channel');
    const spy = jest.spyOn(rss, 'fetchChannelFeed');
    const res = await get('/api/adult/feed/5');
    expect(res.status).toBe(403);
    expect(await res.json()).toHaveProperty('error');
    expect((await get('/api/adult/feed/999')).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('review gate', () => {
  test('stream gate skipped for adult, still enforced for kid', async () => {
    seedFamily();
    db.saveChildProfile(6, 'Emery is nearly 5, Pre-K.');
    seedVideo(db, { video_id: 'grownup01', status: 'pending' });
    const check = jest.spyOn(reviewGate, 'checkPlayable');
    jest.spyOn(innertube, 'getStreamInfo').mockRejectedValue(new Error('no network in test'));

    // Kid: pending video is refused by the gate before any stream lookup.
    const kid = await get('/api/stream/grownup01?profile_id=6');
    expect(kid.status).toBe(403);
    expect(check).toHaveBeenCalledTimes(1);
    // No profile (Roku): judged for the youngest kid, still refused.
    expect((await get('/api/stream/grownup01')).status).toBe(403);
    expect(check).toHaveBeenCalledTimes(2);

    // Adult: gate skipped, goes straight to stream resolution (502 here only
    // because the network is stubbed out).
    const adult = await get('/api/stream/grownup01?profile_id=7');
    expect(adult.status).toBe(502);
    expect(check).toHaveBeenCalledTimes(2);

    // /api/playable: adult playable without a review (even a video KidsTube
    // never saw); kid still refused.
    expect(await (await get('/api/playable/neverseen1?profile_id=7')).json()).toEqual({ playable: true });
    expect(check).toHaveBeenCalledTimes(2);
    expect((await (await get('/api/playable/grownup01?profile_id=6')).json()).playable).toBe(false);
    expect(check).toHaveBeenCalledTimes(3);
  });

  test('adult fills the stream cache, a kid asking for the same video is still refused', async () => {
    seedFamily();
    db.saveChildProfile(6, 'Emery is nearly 5, Pre-K.');
    seedVideo(db, { video_id: 'cachedvid1', status: 'pending' });
    jest.spyOn(innertube, 'getStreamInfo').mockResolvedValue({ formats: [], durationMs: 1000 });
    // Invidious answers with a CDN redirect for the 360p muxed fallback.
    global.fetch.mockImplementation((url, opts) => {
      if (String(url).startsWith(base)) return realFetch(url, opts);
      if (String(url).includes('itag=18')) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://r1.googlevideo.com/videoplayback?id=x' } }));
      }
      return Promise.reject(new Error(`network blocked in test: ${url}`));
    });
    const check = jest.spyOn(reviewGate, 'checkPlayable');

    const adult = await get('/api/stream/cachedvid1?profile_id=7');
    expect(adult.status).toBe(200);
    expect((await adult.json()).cached).toBe(false);
    // Cached now: a second grown-up request is served from the cache.
    expect((await (await get('/api/stream/cachedvid1?profile_id=7')).json()).cached).toBe(true);
    expect(check).not.toHaveBeenCalled();

    // The kid gate runs before the cache lookup.
    const kid = await get('/api/stream/cachedvid1?profile_id=6');
    expect(kid.status).toBe(403);
    expect((await get('/api/stream/cachedvid1')).status).toBe(403);
    expect(check).toHaveBeenCalledTimes(2);
  });

  test('cache hit on a 360p muxed fallback answers the mp4 proxy, not a DASH manifest', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'muxedvid01', status: 'pending' });
    jest.spyOn(innertube, 'getStreamInfo').mockResolvedValue({ formats: [], durationMs: 1000 });
    global.fetch.mockImplementation((url, opts) => {
      if (String(url).startsWith(base)) return realFetch(url, opts);
      if (String(url).includes('itag=18')) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://r1.googlevideo.com/videoplayback?id=m' } }));
      }
      return Promise.reject(new Error(`network blocked in test: ${url}`));
    });

    const first = await (await get('/api/stream/muxedvid01?profile_id=7')).json();
    expect(first).toEqual({ url: expect.stringMatching(/\/api\/proxy\/muxedvid01\/muxed$/), type: 'mp4', cached: false });
    const hit = await (await get('/api/stream/muxedvid01?profile_id=7')).json();
    expect(hit).toEqual({ url: expect.stringMatching(/\/api\/proxy\/muxedvid01\/muxed$/), type: 'mp4', cached: true });
    // The gate still runs before the cache: a kid is refused.
    expect((await get('/api/stream/muxedvid01?profile_id=6')).status).toBe(403);
  });

  test('grown-ups are never the youngest child the gate falls back to', () => {
    seedFamily();
    db.saveChildProfile(5, 'Weston is an 8-year-old second grader.');
    db.saveChildProfile(6, 'Emery is nearly 5, Pre-K.');
    db.saveChildProfile(7, 'Michael is a 2-year-old.'); // nonsense row; must be ignored
    expect(reviewGate.youngestProfile(db).profileId).toBe(6);
  });

  test('kid endpoints refuse a grown-up profile id', async () => {
    seedFamily();
    for (const path of ['/api/feed/7', '/api/related/v1?profile_id=7', '/api/search?q=cats&profile_id=7',
      '/api/subscriptions/7', '/api/offline/manifest/7']) {
      expect([path, (await get(path)).status]).toEqual([path, 403]);
    }
    const post = await fetch(base + '/api/not-interested', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile_id: 7, video_id: 'v1' }),
    });
    expect(post.status).toBe(403);
    const del = await fetch(base + '/api/watch-history/7/v1', { method: 'DELETE' });
    expect(del.status).toBe(403);
    expect((await get('/api/watch-history/5')).status).toBe(200);
  });
});

describe('watch history for grown-ups', () => {
  const post = body => fetch(base + '/api/watch-history', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  test('adult POST records and GET returns it', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'adultvid1' });
    const res = await post({ profile_id: 7, video_id: 'adultvid1', progress_seconds: 60, duration_seconds: 300 });
    expect(res.status).toBe(200);
    const out = await (await get('/api/watch-history/7')).json();
    expect(out.history.map(h => h.video_id)).toEqual(['adultvid1']);
    expect(out.history[0].progress_seconds).toBe(60);
    expect((await (await get('/api/watch-history/8')).json()).history).toEqual([]);
    expect((await (await get('/api/watch-history/5')).json()).history).toEqual([]);
  });

  test('adult completion only touches that adult\'s interest rows', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'adultvid2', duration_seconds: 100 });
    db.getDb().prepare("INSERT INTO video_tags (video_id, tag) VALUES ('adultvid2', 'science')").run();
    await post({ profile_id: 7, video_id: 'adultvid2', progress_seconds: 95, duration_seconds: 100 });
    const rows = db.getDb().prepare("SELECT DISTINCT profile_id FROM profile_interests").all();
    expect(rows.map(r => r.profile_id)).toEqual([7]);
  });

  test('kid POST and GET behave as before', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'kidvid1' });
    expect((await post({ profile_id: 5, video_id: 'kidvid1', progress_seconds: 40, duration_seconds: 300 })).status).toBe(200);
    expect((await post({ video_id: 'kidvid1' })).status).toBe(400);
    expect((await post({ profile_id: 5, video_id: 'kidvid1', progress_seconds: 5 })).status).toBe(200);
    const out = await (await get('/api/watch-history/5')).json();
    expect(out.history.map(h => [h.video_id, h.progress_seconds])).toEqual([['kidvid1', 40]]);
    expect((await (await get('/api/watch-history/7')).json()).history).toEqual([]);
  });
});

describe('kid jobs', () => {
  test('nightly job profile loop sees only kids', async () => {
    seedFamily();
    addChannel(7, 'UCgrown', 'Grown-up channel');
    const getProfiles = jest.spyOn(db, 'getProfiles');
    const whitelisted = jest.spyOn(db, 'getWhitelistedChannels');
    jest.spyOn(youtube, 'getSubscriptions').mockResolvedValue([]);
    const rssAll = jest.spyOn(rss, 'getAllNewVideos').mockResolvedValue([]);

    const out = await cron.runNightlyJob();
    expect(out.success).toBe(true);
    expect(getProfiles).toHaveBeenCalled();
    for (const r of getProfiles.mock.results) expect(r.value.map(p => p.id)).toEqual([5, 6]);
    expect([...new Set(whitelisted.mock.calls.map(c => c[0]))]).toEqual([5, 6]);
    expect(rssAll.mock.calls.flatMap(c => c[0]).map(ch => ch.channel_id)).not.toContain('UCgrown');
  });

  test('nightly refreshes grown-up subscriptions weekly, unpicked, and nothing else', async () => {
    seedFamily();
    addChannel(7, 'UCpicked', 'Picked already');
    // Stale sync so the weekly refresh runs for the grown-up.
    db.getDb().prepare("UPDATE channels SET last_synced = '2020-01-01 00:00:00' WHERE profile_id = 7").run();
    const subs = jest.spyOn(youtube, 'getSubscriptions').mockImplementation(async pid => {
      if (pid === 8) throw new Error('Chelsea has no Google token');
      if (pid === 7) return [
        { channel_id: 'UCpicked', channel_name: 'Picked already', thumbnail_url: null },
        { channel_id: 'UCnewsub', channel_name: 'New sub', thumbnail_url: null },
      ];
      return [];
    });
    const whitelisted = jest.spyOn(db, 'getWhitelistedChannels');
    const rssAll = jest.spyOn(rss, 'getAllNewVideos').mockResolvedValue([]);

    const out = await cron.runNightlyJob();
    expect(out.success).toBe(true);                       // Chelsea's failure didn't break the kid job
    expect(subs.mock.calls.map(c => c[0])).toEqual([5, 6, 7, 8]);
    const rows = db.getChannelsForProfile(7).map(c => [c.channel_id, c.whitelisted]);
    expect(rows).toEqual(expect.arrayContaining([['UCpicked', 1], ['UCnewsub', 0]]));
    expect(rows).toHaveLength(2);
    // Grown-ups get nothing else from the nightly.
    expect(whitelisted.mock.calls.map(c => c[0])).not.toContain(7);
    expect(whitelisted.mock.calls.map(c => c[0])).not.toContain(8);
    expect(rssAll.mock.calls.flatMap(c => c[0]).map(ch => ch.channel_id)).not.toContain('UCnewsub');
  });

  test('search-import review only judges kids', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'imported1' });
    db.getDb().prepare("UPDATE videos SET needs_llm_review = 1, discovery_source = 'search' WHERE video_id = 'imported1'").run();
    const review = jest.fn(async () => ({ approved: true, reason: null, tags: [] }));
    await cron.reviewPendingImports({ approved: 0, rejected: 0 }, { review, delayMs: 0 });
    expect(review).toHaveBeenCalledTimes(2);
    const reviewed = db.getDb().prepare("SELECT profile_id FROM video_reviews WHERE video_id = 'imported1' ORDER BY profile_id").all();
    expect(reviewed.map(r => r.profile_id)).toEqual([5, 6]);
  });
});

describe('Front Row favorite channel -> picked for the grown-up', () => {
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const CH = 'UCabcdefghijklmnopqrstuv';

  test('adds and picks the channel, keeps its name, grown-ups only', async () => {
    seedFamily();
    addChannel(7, CH, 'Mark Rober', 0); // known (e.g. imported) but not picked
    let r = await post('/api/adult/channels/7', { channel_id: CH, channel_name: '' });
    expect(r.status).toBe(200);
    expect((await r.json()).added).toBe(true);
    expect(db.getWhitelistedChannels(7).map(c => [c.channel_id, c.channel_name])).toEqual([[CH, 'Mark Rober']]);
    r = await post('/api/adult/channels/7', { channel_id: CH, channel_name: 'Mark Rober' });
    expect((await r.json()).added).toBe(false);
    expect((await post('/api/adult/channels/5', { channel_id: CH })).status).toBe(403); // a kid
    expect(db.getWhitelistedChannels(5)).toEqual([]);
    expect((await post('/api/adult/channels/7', { channel_id: 'nope' })).status).toBe(400);
    expect((await post('/api/adult/channels/99', { channel_id: CH })).status).toBe(404);
  });
});
