// backend/tests/liveHls.test.js
// Live videos have no DASH/muxed itags: /api/stream answers YouTube's HLS
// manifest from the ANDROID client, cached 30 min. The kid gate still runs first.
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
jest.mock('../src/history-scraper', () => ({
  scrapeWatchHistory: jest.fn(async () => []),
  readWatchHistory: jest.fn(async () => ({ state: 'no_session', videoIds: [], error: null })),
}));

// youtubei.js mocked (via the loader seam): IOS (getStreamInfo) and ANDROID (getLiveHlsUrl) clients.
const HLS = 'https://manifest.googlevideo.com/api/manifest/hls_variant/id/live1.m3u8';
const mockYt = {
  getBasicInfo: jest.fn(),
  session: { player: {} },
};
const mockCreate = jest.fn(async () => mockYt);
const reviewGate = require('../src/reviewGate');
const innertube = require('../src/innertube');
innertube._loadYoutubei = async () => ({
  Innertube: { create: (...a) => mockCreate(...a) },
  UniversalCache: function UniversalCache() {},
});

let db, app, server, base;
const realFetch = global.fetch;
const blockNet = (url, opts) =>
  String(url).startsWith(base) ? realFetch(url, opts) : Promise.reject(new Error(`network blocked in test: ${url}`));

beforeAll(async () => {
  db = setupTestDb();
  reviewGate.ensureSchema(db);
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  jest.spyOn(global, 'fetch').mockImplementation(blockNet);
});
afterAll(async () => {
  global.fetch.mockRestore();
  await new Promise(r => server.close(r));
});
beforeEach(() => {
  mockCreate.mockClear();
  mockYt.getBasicInfo.mockReset();
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(global, 'fetch').mockImplementation(blockNet);
  db.getDb().prepare('DELETE FROM video_reviews').run();
  teardownTestDb(db);
});

const get = (path) => fetch(base + path);

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (7, 'Michael', 'adult')").run();
}

// IOS: live, no formats. ANDROID: HLS manifest.
function liveVideo() {
  mockYt.getBasicInfo.mockImplementation(async (id, { client }) => (client === 'ANDROID'
    ? { basic_info: { is_live: true }, playability_status: { status: 'OK' }, streaming_data: { hls_manifest_url: HLS } }
    : { basic_info: { is_live: true }, playability_status: { status: 'OK' }, streaming_data: { adaptive_formats: [] } }));
}

describe('live HLS stream', () => {
  test('live video → hls answer from the ANDROID client; cache hit returns hls again', async () => {
    seedFamily();
    liveVideo();

    const first = await get('/api/stream/livevid001?profile_id=7');
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ url: HLS, type: 'hls', live: true, cached: false });
    const clients = mockYt.getBasicInfo.mock.calls.map(c => c[1].client);
    expect(clients).toEqual(['IOS', 'ANDROID']);
    // Own ANDROID client instance, IOS client keeps its client_type.
    expect(mockCreate.mock.calls.some(c => c[0].client_type === 'IOS')).toBe(true);
    expect(mockCreate.mock.calls.some(c => !c[0].client_type)).toBe(true);
    // No Invidious itag 136 / 18 fallbacks tried for a known-live video.
    const invidious = global.fetch.mock.calls.map(c => String(c[0])).filter(u => u.includes('latest_version'));
    expect(invidious.some(u => /itag=(136|18)\b/.test(u))).toBe(false);

    mockYt.getBasicInfo.mockClear();
    const hit = await (await get('/api/stream/livevid001?profile_id=7')).json();
    expect(hit).toEqual({ url: HLS, type: 'hls', live: true, cached: true });
    expect(mockYt.getBasicInfo).not.toHaveBeenCalled();

    // DASH manifest and proxy refuse an HLS cache entry with 404, no crash.
    expect((await get('/api/manifest/livevid001')).status).toBe(404);
    for (const track of ['video', 'audio', 'muxed']) {
      expect((await get(`/api/proxy/livevid001/${track}`)).status).toBe(404);
    }
  });

  test('no DASH/muxed stream and not flagged live → HLS fallback still tried', async () => {
    seedFamily();
    jest.spyOn(innertube, 'getStreamInfo').mockResolvedValue({ formats: [], durationMs: 1000 });
    const hls = jest.spyOn(innertube, 'getLiveHlsUrl').mockResolvedValue(HLS);
    const body = await (await get('/api/stream/livevid002?profile_id=7')).json();
    expect(body).toEqual({ url: HLS, type: 'hls', live: true, cached: false });
    expect(hls).toHaveBeenCalledWith('livevid002');
  });

  test('HLS lookup also fails → the existing 502', async () => {
    seedFamily();
    jest.spyOn(innertube, 'getStreamInfo').mockResolvedValue({ formats: [], durationMs: 1000 });
    jest.spyOn(innertube, 'getLiveHlsUrl').mockRejectedValue(new Error('No HLS manifest available'));
    const res = await get('/api/stream/livevid003?profile_id=7');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('Stream unavailable');
  });

  test('non-live video unchanged: muxed fallback, no HLS lookup', async () => {
    seedFamily();
    jest.spyOn(innertube, 'getStreamInfo').mockResolvedValue({ formats: [], durationMs: 1000 });
    const hls = jest.spyOn(innertube, 'getLiveHlsUrl');
    global.fetch.mockImplementation((url, opts) => {
      if (String(url).startsWith(base)) return realFetch(url, opts);
      if (String(url).includes('itag=18')) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://r1.googlevideo.com/videoplayback?id=m' } }));
      }
      return Promise.reject(new Error(`network blocked in test: ${url}`));
    });
    const body = await (await get('/api/stream/vodvideo01?profile_id=7')).json();
    expect(body).toEqual({ url: expect.stringMatching(/\/api\/proxy\/vodvideo01\/muxed$/), type: 'mp4', cached: false });
    expect(hls).not.toHaveBeenCalled();
  });

  test('kid gate runs first: a refused kid never reaches the HLS lookup or the hls cache', async () => {
    seedFamily();
    db.saveChildProfile(6, 'Emery is nearly 5, Pre-K.');
    seedVideo(db, { video_id: 'livevid004', status: 'pending' });
    liveVideo();
    const check = jest.spyOn(reviewGate, 'checkPlayable').mockResolvedValue({ playable: false, reason: 'rejected' });
    const hls = jest.spyOn(innertube, 'getLiveHlsUrl');

    expect((await get('/api/stream/livevid004?profile_id=6')).status).toBe(403);
    expect(hls).not.toHaveBeenCalled();

    // Adult fills the hls cache; the kid is still refused before the cache.
    expect((await (await get('/api/stream/livevid004?profile_id=7')).json()).type).toBe('hls');
    expect((await get('/api/stream/livevid004?profile_id=6')).status).toBe(403);
    expect((await get('/api/stream/livevid004')).status).toBe(403);
    expect(check).toHaveBeenCalledTimes(3);
  });
});
