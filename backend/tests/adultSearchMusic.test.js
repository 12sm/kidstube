// backend/tests/adultSearchMusic.test.js
// Front Row's grown-up extras: open search (Invidious), live-now streams on
// picked channels, and the per-channel music flag (recent uploads' YouTube category).
const { setupTestDb, seedProfile, teardownTestDb } = require('./helpers/testDb');
jest.mock('../src/history-scraper', () => ({
  scrapeWatchHistory: jest.fn(async () => []),
  readWatchHistory: jest.fn(async () => ({ state: 'no_session', videoIds: [], error: null })),
}));

const rss = require('../src/rss');
const reviewGate = require('../src/reviewGate');
const adultFeed = require('../src/adultFeed');
const adultSearch = require('../src/adultSearch');

let db, app, server, base;
const realFetch = global.fetch;
const savedKey = process.env.YOUTUBE_API_KEY;

// Route outgoing fetches to `handler(url)`; it returns a JSON-able body, a
// Response, or throws. Calls to our own test server go through for real.
let netCalls = [];
function mockNet(handler) {
  netCalls = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (url, opts) => {
    url = String(url);
    if (url.startsWith(base)) return realFetch(url, opts);
    netCalls.push(url);
    const out = await handler(url);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}
const blocked = url => { throw new Error(`network blocked in test: ${url}`); };
const calls = re => netCalls.filter(u => re.test(u)).length;

beforeAll(async () => {
  db = setupTestDb();
  reviewGate.ensureSchema(db);
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  delete process.env.YOUTUBE_API_KEY;
  mockNet(blocked);
});
afterAll(async () => {
  if (savedKey === undefined) delete process.env.YOUTUBE_API_KEY; else process.env.YOUTUBE_API_KEY = savedKey;
  await new Promise(r => server.close(r));
});
afterEach(() => {
  jest.restoreAllMocks();
  adultFeed.clearCache();
  adultSearch.clearCache();
  teardownTestDb(db);
});

const get = path => fetch(base + path);

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (7, 'Michael', 'adult')").run();
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (8, 'Chelsea', 'adult')").run();
}
function addChannel(profileId, channelId, name) {
  db.upsertChannel({ channel_id: channelId, profile_id: profileId, channel_name: name, thumbnail_url: `https://img/${channelId}`, whitelisted: 1 });
}
function rssXml(channelId, entries) {
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">${
    entries.map(([id, title, published]) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><yt:channelId>${channelId}</yt:channelId><title>${title}</title><author><name>RSS ${channelId}</name></author><published>${published}</published></entry>`).join('')
  }</feed>`;
}
const T = 1761000000; // 2025-10-20T22:40:00Z
const inv = (videoId, extra = {}) => ({
  type: 'video', videoId, title: `T ${videoId}`, author: `Au ${videoId}`, authorId: `UC_${videoId}`,
  videoThumbnails: [{ quality: 'medium', url: 'http://invidious:3000/vi/x/mq.jpg' }],
  published: T, lengthSeconds: 600, liveNow: false, ...extra,
});

// ── Search ──────────────────────────────────────────────────────────────────

describe('GET /api/adult/search/:profileId', () => {
  const mainResults = [
    inv('long1'),
    inv('short1', { lengthSeconds: 45 }),
    inv('short2', { lengthSeconds: 120, url: 'https://www.youtube.com/shorts/short2' }),
    { type: 'channel', authorId: 'UCchan', author: 'A channel' },
    inv('live1', { lengthSeconds: 0, liveNow: true }),
    inv('long2', { lengthSeconds: '75' }),
    inv('upcoming', { lengthSeconds: 0, isUpcoming: true }),
    inv('premiere', { lengthSeconds: 0, premiere: true }),
  ];
  // live2 is on air but Invidious says liveNow:false (seen on real data): length 0 + not upcoming = live.
  const liveResults = [inv('live1', { lengthSeconds: 0, liveNow: true }), inv('live2', { lengthSeconds: 0 }), inv('ended', { lengthSeconds: 3000 })];
  function invidiousSearch(url) {
    if (!/\/api\/v1\/search\?/.test(url)) return blocked(url);
    return /features=live/.test(url) ? liveResults : mainResults;
  }

  test('maps fields, puts live first, drops Shorts, caches 10 minutes', async () => {
    seedFamily();
    mockNet(invidiousSearch);
    const res = await get('/api/adult/search/7?q=Lofi%20Beats');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.videos.map(v => v.video_id)).toEqual(['live1', 'live2', 'long1', 'long2']);
    expect(body.videos[2]).toEqual({
      video_id: 'long1', title: 'T long1', channel_id: 'UC_long1', channel_name: 'Au long1',
      thumbnail_url: 'https://i.ytimg.com/vi/long1/hqdefault.jpg',
      published_at: new Date(T * 1000).toISOString(), duration_seconds: 600, live: false,
    });
    expect(body.videos[0]).toMatchObject({ video_id: 'live1', live: true, duration_seconds: null });
    expect(body.videos[3].duration_seconds).toBe(75);
    expect(netCalls.every(u => u.startsWith('http://invidious:3000/api/v1/search?q=lofi%20beats&type=video'))).toBe(true);

    // limit, and the cache (same query, different spelling) makes no new calls.
    const n = netCalls.length;
    const limited = await (await get('/api/adult/search/8?q=lofi%20%20beats&limit=2')).json();
    expect(limited.videos.map(v => v.video_id)).toEqual(['live1', 'live2']);
    expect(netCalls.length).toBe(n);
    // Nothing written to the shared videos table.
    expect(db.getVideoById('long1')).toBeFalsy();
  });

  test('refuses kid ids (403) and unknown ids (404) without searching', async () => {
    seedFamily();
    mockNet(invidiousSearch);
    const kid = await get('/api/adult/search/5?q=cats');
    expect(kid.status).toBe(403);
    expect(await kid.json()).toHaveProperty('error');
    expect((await get('/api/adult/search/999?q=cats')).status).toBe(404);
    expect((await get('/api/adult/search/7')).status).toBe(400);
    expect(netCalls).toHaveLength(0);
  });

  test('Invidious down -> 502 {error}, not cached', async () => {
    seedFamily();
    mockNet(() => new Response('bad gateway', { status: 500 }));
    const res = await get('/api/adult/search/7?q=cats');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: expect.any(String) });

    mockNet(url => { throw new Error('ECONNREFUSED'); });
    expect((await get('/api/adult/search/7?q=cats')).status).toBe(502);
    expect(netCalls.length).toBeGreaterThan(0); // retried, not served from cache

    // Live search failing alone is fine.
    mockNet(url => (/features=live/.test(url) ? new Response('x', { status: 500 }) : mainResults));
    const ok = await (await get('/api/adult/search/7?q=cats')).json();
    expect(ok.videos.map(v => v.video_id)).toEqual(['long1', 'live1', 'long2']); // main order kept
  });

  test('gives up at the deadline', async () => {
    mockNet(() => new Promise(() => {})); // hangs forever
    const t0 = Date.now();
    await expect(adultSearch.search('slow', { timeoutMs: 200 })).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(adultSearch.SEARCH_TIMEOUT_MS).toBe(8000);
  });
});

// ── Music flag ──────────────────────────────────────────────────────────────

describe('channels[].music', () => {
  // Real-data shape: Everyday Astronaut has Music among its channel topics but
  // uploads Science & Technology (28); Lofi Girl uploads Music (10).
  const CATS = {
    UCpop: ['10', '10', '10', '10', '22'],   // 4/5 music -> music
    UCastro: ['28', '28', '28', '10', '28'], // mostly science -> not music
    UChalf: ['10', '10', '24', '24'],        // exactly half -> not music
    UCempty: [],                             // no uploads -> not music
  };
  const rssFor = id => rssXml(id, (CATS[id] || []).map((_, i) => [`${id}v${i}`, `${id} ${i}`, `2026-10-2${i}T10:00:00Z`]));
  const ytVideos = url => {
    const ids = decodeURIComponent(url.match(/[?&]id=([^&]+)/)[1]).split(',');
    return { items: ids.map(vid => {
      const [, ch, i] = vid.match(/^(UC\w+?)v(\d+)$/);
      return { id: vid, snippet: { categoryId: CATS[ch][+i] } };
    }) };
  };

  test('most recent uploads in category 10 = music; cached 7 days', async () => {
    seedFamily();
    process.env.YOUTUBE_API_KEY = 'test-key';
    for (const [id, name] of [['UCpop', 'Pop'], ['UCastro', 'Astro'], ['UChalf', 'Half'], ['UCempty', 'Empty']]) addChannel(7, id, name);
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => rssFor(id));
    const handler = url => {
      if (url.startsWith('https://www.googleapis.com/youtube/v3/videos?')) return ytVideos(url);
      if (/\/streams$/.test(url)) return { videos: [] };
      return blocked(url);
    };
    mockNet(handler);

    const body = await (await get('/api/adult/feed/7')).json();
    expect(Object.fromEntries(body.channels.map(c => [c.channel_id, c.music])))
      .toEqual({ UCpop: true, UCastro: false, UChalf: false, UCempty: false });
    const yt = netCalls.filter(u => u.includes('googleapis.com'));
    expect(yt).toHaveLength(1); // 14 videos fit in one videos.list call
    expect(yt[0]).toMatch(/\/videos\?part=snippet/);
    expect(netCalls.some(u => /\/channels\?/.test(u))).toBe(false); // topicDetails no longer used

    // Within 7 days (feed caches cleared too): no repeat API call.
    adultFeed.clearCache();
    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 6 * 24 * 3600 * 1000);
    mockNet(handler);
    const again = await (await get('/api/adult/feed/7')).json();
    expect(again.channels.find(c => c.channel_id === 'UCpop').music).toBe(true);
    expect(calls(/googleapis/)).toBe(0);

    // After 7 days it re-checks.
    adultFeed.clearCache();
    Date.now.mockReturnValue(realNow + 8 * 24 * 3600 * 1000);
    mockNet(handler);
    await get('/api/adult/feed/7');
    expect(calls(/googleapis/)).toBe(1);
  });

  test('looks at up to 10 recent uploads, 50 videos per API call; RSS failure is not cached', async () => {
    process.env.YOUTUBE_API_KEY = 'test-key';
    const ids = Array.from({ length: 6 }, (_, i) => `UCm${i}`);
    for (const id of ids) CATS[id] = Array(15).fill('10');
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => (id === 'UCnorss' ? null : rssFor(id)));
    mockNet(ytVideos);
    const flags = await adultFeed.musicFlags([...ids, 'UCnorss']);
    const yt = netCalls.filter(u => u.includes('googleapis.com'));
    const asked = yt.flatMap(u => decodeURIComponent(u.match(/[?&]id=([^&]+)/)[1]).split(','));
    expect(asked).toHaveLength(60); // 6 channels x 10 recent
    expect(yt).toHaveLength(2);
    expect(ids.every(id => flags.get(id) === true)).toBe(true);
    expect(flags.get('UCnorss')).toBe(false);
    expect(db.getChannelMusic(['UCnorss'])).toEqual([]); // retried next time
  });

  test('falls back to Invidious channel info without an API key', async () => {
    mockNet(url => {
      if (url.endsWith('/api/v1/channels/UCtopic')) return { author: 'Some Artist - Topic', tags: [] };
      if (url.endsWith('/api/v1/channels/UCtag')) return { author: 'Band', tags: ['Music', 'rock'] };
      if (url.endsWith('/api/v1/channels/UCcook')) return { author: 'Cook', tags: ['cooking'] };
      throw new Error('ECONNREFUSED');
    });
    const flags = await adultFeed.musicFlags(['UCtopic', 'UCtag', 'UCcook', 'UCdown']);
    expect(Object.fromEntries(flags)).toEqual({ UCtopic: true, UCtag: true, UCcook: false, UCdown: false });
    expect(calls(/googleapis/)).toBe(0);
    // The failed one isn't cached; the rest are.
    expect(db.getChannelMusic(['UCtopic', 'UCtag', 'UCcook', 'UCdown']).map(r => r.channel_id).sort()).toEqual(['UCcook', 'UCtag', 'UCtopic']);
  });
});

// ── Live now ────────────────────────────────────────────────────────────────

describe('lives', () => {
  test('live streams on picked channels, de-duplicated from videos, cached 10 minutes', async () => {
    seedFamily();
    addChannel(7, 'UCa', 'Alpha');
    addChannel(7, 'UCb', 'Bravo');
    addChannel(7, 'UCdown', 'Down');
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => (id === 'UCa'
      ? rssXml('UCa', [['onair1', 'On air', '2026-10-25T10:00:00Z'], ['a1', 'A one', '2026-10-24T10:00:00Z']])
      : rssXml(id, [])));
    mockNet(url => {
      if (url === 'http://invidious:3000/api/v1/channels/UCa/streams') {
        return { videos: [
          inv('onair1', { liveNow: true, lengthSeconds: 0, author: 'x', authorId: 'UCa' }),
          inv('past1', { liveNow: false, lengthSeconds: 7200, authorId: 'UCa' }),
          inv('soon1', { liveNow: false, lengthSeconds: 0, isUpcoming: true, authorId: 'UCa' }),
          inv('prem1', { liveNow: false, lengthSeconds: 0, premiere: true, authorId: 'UCa' }),
        ] };
      }
      if (url === 'http://invidious:3000/api/v1/channels/UCb/streams') return [inv('onair2', { liveNow: false, lengthSeconds: 0, isUpcoming: false, published: T + 60 })]; // 24/7 stream as real Invidious reports it
      if (url.endsWith('/UCdown/streams')) return new Response('nope', { status: 500 });
      return blocked(url);
    });

    const body = await (await get('/api/adult/feed/7')).json();
    expect(body.lives.map(v => v.video_id)).toEqual(['onair2', 'onair1']);
    expect(body.lives[1]).toEqual({
      video_id: 'onair1', title: 'T onair1', channel_id: 'UCa', channel_name: 'Alpha',
      thumbnail_url: 'https://i.ytimg.com/vi/onair1/hqdefault.jpg',
      published_at: new Date(T * 1000).toISOString(), duration_seconds: null, live: true,
    });
    expect(body.videos.map(v => v.video_id)).toEqual(['a1']);
    expect(body.videos.every(v => v.live === false)).toBe(true);

    const n = calls(/\/streams$/);
    await get('/api/adult/feed/7');
    expect(calls(/\/streams$/)).toBe(n + 1); // only the failed channel is retried
  });

  test('whole call respects the deadline: slow lives and music are left out', async () => {
    process.env.YOUTUBE_API_KEY = 'test-key';
    const channels = [{ channel_id: 'UCfast', channel_name: 'Fast' }, { channel_id: 'UCslow', channel_name: 'Slow' }];
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => rssXml(id, [[`${id}v`, id, '2026-10-20T10:00:00Z']]));
    mockNet(url => {
      if (url.endsWith('/UCfast/streams')) return [inv('fastlive', { liveNow: true, lengthSeconds: 0 })];
      return new Promise(() => {}); // slow streams + YouTube API hang forever
    });
    const t0 = Date.now();
    const feed = await adultFeed.buildAdultFeed(channels, { deadlineMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(feed.lives.map(v => v.video_id)).toEqual(['fastlive']);
    expect(feed.videos.map(v => v.video_id).sort()).toEqual(['UCfastv', 'UCslowv']);
    expect(feed.channels.map(c => c.music)).toEqual([false, false]);
  });

  test('kid ids still refused on the feed', async () => {
    seedFamily();
    const res = await get('/api/adult/feed/5');
    expect(res.status).toBe(403);
    expect(netCalls).toHaveLength(0);
  });
});

// ── Lives confirmed with YouTube ────────────────────────────────────────────

describe('live confirmation (YouTube videos.list liveBroadcastContent)', () => {
  const ytLive = verdicts => url => {
    if (!url.startsWith('https://www.googleapis.com/youtube/v3/videos?')) return null;
    const ids = decodeURIComponent(url.match(/[?&]id=([^&]+)/)[1]).split(',');
    return { items: ids.filter(id => verdicts[id]).map(id => ({ id, snippet: { liveBroadcastContent: verdicts[id] } })) };
  };
  const z = (id, ch, dt) => inv(id, { lengthSeconds: 0, liveNow: false, authorId: ch, published: T + dt });
  function feedNet(yt) {
    mockNet(url => {
      if (url.endsWith('/UClofi/streams')) return [z('lofi1', 'UClofi', 30), z('lofi2', 'UClofi', 20), z('lofi3', 'UClofi', 10)];
      if (url.endsWith('/UCnoise/streams')) return [z('wn1', 'UCnoise', 25), z('wn2', 'UCnoise', 15), z('wn3', 'UCnoise', 5), z('wn4', 'UCnoise', 1)];
      if (url.endsWith('/UCtwis/streams')) return [z('twis1', 'UCtwis', 40)]; // upcoming, not flagged by Invidious
      const out = yt(url);
      if (out) return out;
      return blocked(url);
    });
  }
  function seedLiveChannels() {
    seedFamily();
    addChannel(7, 'UClofi', 'Lofi');
    addChannel(7, 'UCnoise', 'Noise');
    addChannel(7, 'UCtwis', 'Startups');
    jest.spyOn(rss, 'fetchChannelFeed').mockImplementation(async id => rssXml(id, []));
  }
  const verdicts = { lofi1: 'live', lofi2: 'live', wn1: 'live', wn2: 'live', wn3: 'live', wn4: 'live', twis1: 'upcoming' }; // lofi3 gone

  test('only YouTube-confirmed lives, 2 per channel round-robin, verdicts cached 10 min', async () => {
    seedLiveChannels();
    process.env.YOUTUBE_API_KEY = 'test-key';
    feedNet(ytLive(verdicts));
    const body = await (await get('/api/adult/feed/7')).json();
    expect(body.lives.map(v => v.video_id)).toEqual(['lofi1', 'wn1', 'lofi2', 'wn2']);
    expect(body.lives.every(v => v.live === true && v.duration_seconds === null)).toBe(true);
    const yt = netCalls.filter(u => u.includes('/youtube/v3/videos?'));
    expect(yt.filter(u => /lofi1/.test(u))).toHaveLength(1); // one videos.list call for all candidates
    expect(decodeURIComponent(yt.find(u => /lofi1/.test(u)).match(/[?&]id=([^&]+)/)[1]).split(',').sort())
      .toEqual(['lofi1', 'lofi2', 'lofi3', 'twis1', 'wn1', 'wn2', 'wn3', 'wn4']);

    // Within 10 minutes: streams and verdicts both cached, no live re-checks.
    feedNet(ytLive(verdicts));
    await get('/api/adult/feed/7');
    expect(calls(/\/streams$/)).toBe(0);
    expect(netCalls.filter(u => /\/youtube\/v3\/videos\?.*lofi1/.test(u))).toHaveLength(0);
  });

  test('YouTube failing or no API key falls back to the zero-length rule (still capped)', async () => {
    seedLiveChannels();
    process.env.YOUTUBE_API_KEY = 'test-key';
    feedNet(url => (url.includes('googleapis.com') ? new Response('quota', { status: 403 }) : null));
    const body = await (await get('/api/adult/feed/7')).json();
    expect(body.lives.map(v => v.video_id)).toEqual(['twis1', 'lofi1', 'wn1', 'lofi2', 'wn2']);

    adultFeed.clearCache();
    delete process.env.YOUTUBE_API_KEY;
    const lives = await adultFeed.buildLives([{ channel_id: 'UCtwis', channel_name: 'Startups' }]);
    expect(lives.map(v => v.video_id)).toEqual(['twis1']);
  });

  test('search: heuristic lives are confirmed, others untouched', async () => {
    seedFamily();
    process.env.YOUTUBE_API_KEY = 'test-key';
    mockNet(url => {
      if (/\/api\/v1\/search\?/.test(url)) {
        return /features=live/.test(url)
          ? [inv('real', { lengthSeconds: 0, liveNow: true }), inv('soon', { lengthSeconds: 0 })]
          : [inv('vod1'), inv('soon', { lengthSeconds: 0 }), inv('vod2', { lengthSeconds: 90 })];
      }
      return ytLive({ real: 'live', soon: 'upcoming', vod1: 'none', vod2: 'none' })(url) || blocked(url);
    });
    const body = await (await get('/api/adult/search/7?q=startups')).json();
    expect(body.videos.map(v => v.video_id)).toEqual(['real', 'vod1', 'vod2']);
    const yt = netCalls.filter(u => u.includes('googleapis.com'));
    expect(yt).toHaveLength(1);
    expect(decodeURIComponent(yt[0].match(/[?&]id=([^&]+)/)[1]).split(',').sort()).toEqual(['real', 'soon']);
  });
});
