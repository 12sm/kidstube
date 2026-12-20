// backend/tests/syncStatus.test.js
// "YouTube login expired" alerts: the nightly records whether each kid's Google
// token and saved YouTube login still work; /api/sync-status turns that into
// one plain sentence per kid, only for something that used to work.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-sync-'));
fs.mkdirSync(path.join(DATA_DIR, 'sessions'));
process.env.DATA_DIR = DATA_DIR;

const { setupTestDb, seedProfile, teardownTestDb } = require('./helpers/testDb');
jest.mock('../src/history-scraper', () => {
  const actual = jest.requireActual('../src/history-scraper');
  return { ...actual, readWatchHistory: jest.fn(actual.readWatchHistory) };
});

const historyScraper = require('../src/history-scraper');
const youtube = require('../src/youtube');
const rss = require('../src/rss');
const kidUpkeep = require('../src/kidUpkeep');
const syncStatus = require('../src/syncStatus');
const cron = require('../src/cron');

let db, app, server, base;
const realFetch = global.fetch;
const blockNetwork = () => jest.spyOn(global, 'fetch').mockImplementation((url, opts) =>
  String(url).startsWith(base) ? realFetch(url, opts) : Promise.reject(new Error(`network blocked in test: ${url}`)));

beforeAll(async () => {
  db = setupTestDb();
  app = require('../src/server');
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  blockNetwork();
});
afterAll(async () => {
  global.fetch.mockRestore();
  await new Promise(r => server.close(r));
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  blockNetwork();
  historyScraper.readWatchHistory.mockReset();
  historyScraper.readWatchHistory.mockImplementation(jest.requireActual('../src/history-scraper').readWatchHistory);
  for (const f of fs.readdirSync(path.join(DATA_DIR, 'sessions'))) fs.unlinkSync(path.join(DATA_DIR, 'sessions', f));
  teardownTestDb(db);
});

const SECRET_REFRESH = 'enc-refresh-token-SECRET';
const SECRET_ACCESS = 'enc-access-token-SECRET';
function seedKid(id, name, { token = false } = {}) {
  seedProfile(db, { id, name });
  if (token) db.updateProfileTokens(id, SECRET_ACCESS, SECRET_REFRESH);
  return db.getProfile(id);
}
function writeSession(id, mtime = new Date(Date.now() - 30 * 86400e3)) {
  const f = path.join(DATA_DIR, 'sessions', `profile_${id}.json`);
  fs.writeFileSync(f, JSON.stringify({ cookies: [{ name: 'SID', value: 'COOKIE-SECRET' }], origins: [] }));
  fs.utimesSync(f, mtime, mtime);
}
const recentChannel = id => db.upsertChannel({ channel_id: `UC${id}`, profile_id: id, channel_name: 'Chan', thumbnail_url: null, whitelisted: 1 });

function gaxiosError(message, status, extra = {}) {
  const err = new Error(message);
  err.response = { status, data: extra.data || {} };
  err.status = status;
  if (extra.errors) err.errors = extra.errors;
  return err;
}
const invalidGrant = () => gaxiosError('invalid_grant', 400, { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });
const forbidden = () => gaxiosError('Access forbidden. The request may not be properly authorized.', 403, { errors: [{ reason: 'forbidden' }] });
const quota = () => gaxiosError('The request cannot be completed because you have exceeded your quota.', 403, { errors: [{ reason: 'quotaExceeded' }] });

const getStatus = async () => {
  const r = await fetch(`${base}/api/sync-status`);
  expect(r.status).toBe(200);
  return r.json();
};

describe('classifyGoogleError', () => {
  test('maps Google failures to states', () => {
    expect(syncStatus.classifyGoogleError(invalidGrant())).toBe('expired');
    expect(syncStatus.classifyGoogleError(new Error('invalid_grant'))).toBe('expired');
    expect(syncStatus.classifyGoogleError(forbidden())).toBe('forbidden');
    expect(syncStatus.classifyGoogleError(new Error('Profile 5 has no connected Google account'))).toBe('not_connected');
  });
  test('quota and network errors say nothing about the login', () => {
    expect(syncStatus.classifyGoogleError(quota())).toBeNull();
    expect(syncStatus.classifyGoogleError(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'))).toBeNull();
    expect(syncStatus.classifyGoogleError(gaxiosError('Backend Error', 503))).toBeNull();
  });
});

describe('google status from syncSubscriptions', () => {
  test('weekly sync: ok, then invalid_grant -> expired with the error text', async () => {
    const kid = seedKid(5, 'Weston', { token: true });
    jest.spyOn(youtube, 'getSubscriptions').mockResolvedValueOnce([]);
    await cron.syncSubscriptions(kid);
    let row = syncStatus.get(5);
    expect(row.google_state).toBe('ok');
    expect(row.google_ok_at).toBeTruthy();
    const okAt = row.google_ok_at;

    youtube.getSubscriptions.mockRejectedValueOnce(invalidGrant());
    await expect(cron.syncSubscriptions(kid)).rejects.toThrow('invalid_grant');
    row = syncStatus.get(5);
    expect(row.google_state).toBe('expired');
    expect(row.google_error).toMatch(/invalid_grant/);
    expect(row.google_ok_at).toBe(okAt);                 // last good time kept
    expect(row.google_checked_at >= okAt).toBe(true);
  });

  test('403 Access forbidden -> forbidden; no token -> not_connected', async () => {
    const kid = seedKid(6, 'Emery', { token: true });
    jest.spyOn(youtube, 'getSubscriptions').mockRejectedValueOnce(forbidden());
    await expect(cron.syncSubscriptions(kid)).rejects.toThrow();
    expect(syncStatus.get(6).google_state).toBe('forbidden');

    const none = seedKid(7, 'Tokenless');
    youtube.getSubscriptions.mockRestore();             // the real call refuses: no token
    await expect(cron.syncSubscriptions(none)).rejects.toThrow(/no connected Google account/);
    expect(syncStatus.get(7).google_state).toBe('not_connected');
  });

  test('weekly sync skipped: still a cheap login check every night', async () => {
    const kid = seedKid(5, 'Weston', { token: true });
    recentChannel(5);
    const subs = jest.spyOn(youtube, 'getSubscriptions');
    const check = jest.spyOn(youtube, 'checkConnection').mockResolvedValueOnce(true);
    await cron.syncSubscriptions(kid);
    expect(subs).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith(5);
    expect(syncStatus.get(5).google_state).toBe('ok');

    check.mockRejectedValueOnce(invalidGrant());
    await expect(cron.syncSubscriptions(kid)).rejects.toThrow();
    expect(syncStatus.get(5).google_state).toBe('expired');
    expect(subs).not.toHaveBeenCalled();
  });

  test('a quota or network error keeps the last state', async () => {
    const kid = seedKid(5, 'Weston', { token: true });
    recentChannel(5);
    const check = jest.spyOn(youtube, 'checkConnection').mockResolvedValueOnce(true);
    await cron.syncSubscriptions(kid);
    check.mockRejectedValueOnce(quota());
    await expect(cron.syncSubscriptions(kid)).rejects.toThrow();
    const row = syncStatus.get(5);
    expect(row.google_state).toBe('ok');
    expect(row.google_error).toMatch(/quota/);
  });

  test('the nightly job checks every kid, even when the weekly sync is skipped', async () => {
    seedKid(5, 'Weston', { token: true });
    seedKid(6, 'Emery', { token: true });
    recentChannel(5); recentChannel(6);
    const check = jest.spyOn(youtube, 'checkConnection').mockImplementation(async id => {
      if (id === 5) throw invalidGrant();
      return true;
    });
    jest.spyOn(youtube, 'getSubscriptions').mockResolvedValue([]);
    jest.spyOn(rss, 'getAllNewVideos').mockResolvedValue([]);
    historyScraper.readWatchHistory.mockResolvedValue({ state: 'no_session', videoIds: [], error: null });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // Nightly upkeep reaches YouTube; not what this test is about.
    jest.spyOn(kidUpkeep, 'sweepRemoved').mockResolvedValue({ checked: 0, removed: 0, unknown: 0 });
    jest.spyOn(kidUpkeep, 'prereviewKidChannels').mockResolvedValue({ approved: 0, rejected: 0, error: 0 });

    const out = await cron.runNightlyJob();
    expect(out.success).toBe(true);
    expect(check.mock.calls.map(c => c[0])).toEqual([5, 6]);
    expect(syncStatus.get(5).google_state).toBe('expired');
    expect(syncStatus.get(6).google_state).toBe('ok');
    expect(syncStatus.get(5).history_state).toBe('no_session');
  });
});

describe('history status from the nightly scrape', () => {
  test('no session file -> no_session (real scraper, no browser needed)', async () => {
    const kid = seedKid(5, 'Weston');
    await cron.discoverFromHistory(kid, {}, { calls: 0, cap: 0 });
    expect(syncStatus.get(5).history_state).toBe('no_session');
  });

  test('entries -> ok; then sign-in redirect -> expired, last ok kept', async () => {
    const kid = seedKid(5, 'Weston');
    jest.spyOn(youtube, 'getVideoMetadata').mockResolvedValue([]);
    historyScraper.readWatchHistory.mockResolvedValueOnce({ state: 'ok', videoIds: ['abcdefghijk'], error: null });
    await cron.discoverFromHistory(kid, {}, { calls: 0, cap: 0 });
    let row = syncStatus.get(5);
    expect(row.history_state).toBe('ok');
    const okAt = row.history_ok_at;
    expect(okAt).toBeTruthy();

    historyScraper.readWatchHistory.mockResolvedValueOnce({ state: 'expired', videoIds: [], error: 'Redirected to the Google sign-in page' });
    await cron.discoverFromHistory(kid, {}, { calls: 0, cap: 0 });
    row = syncStatus.get(5);
    expect(row.history_state).toBe('expired');
    expect(row.history_error).toMatch(/sign-in/);
    expect(row.history_ok_at).toBe(okAt);
  });

  test('a page that fails to load keeps the last state', async () => {
    const kid = seedKid(5, 'Weston');
    syncStatus.setHistory(5, 'ok');
    historyScraper.readWatchHistory.mockRejectedValueOnce(new Error('page.goto: Timeout 30000ms exceeded'));
    await cron.discoverFromHistory(kid, {}, { calls: 0, cap: 0 });
    const row = syncStatus.get(5);
    expect(row.history_state).toBe('ok');
    expect(row.history_error).toMatch(/Timeout/);
  });

  test('classifyHistoryPage: sign-in redirect or no entries = expired, entries = ok', () => {
    const { classifyHistoryPage } = historyScraper;
    expect(classifyHistoryPage({ url: 'https://accounts.google.com/v3/signin/identifier?continue=x', videoIds: [] }).state).toBe('expired');
    expect(classifyHistoryPage({ url: 'https://www.youtube.com/feed/history', videoIds: [] }).state).toBe('expired');
    expect(classifyHistoryPage({ url: 'https://www.youtube.com/feed/history', videoIds: ['abcdefghijk'] }).state).toBe('ok');
  });
});

describe('GET /api/sync-status', () => {
  test("Weston: expired Google token, no session -> Google alert; kids only, no secrets", async () => {
    seedKid(5, 'Weston', { token: true });
    db.getDb().prepare("INSERT INTO profiles (id, name, kind) VALUES (9, 'Michael', 'adult')").run();
    syncStatus.noteGoogleError(5, invalidGrant());

    const body = await getStatus();
    expect(body.profiles.map(p => p.id)).toEqual([5]);
    const [w] = body.profiles;
    expect(w).toEqual({
      id: 5, name: 'Weston',
      google: { state: 'expired', error: expect.stringMatching(/invalid_grant/), checked_at: expect.any(String), ok_at: null },
      history: { state: 'no_session', error: null, checked_at: null, ok_at: null },
      alert: "Weston's Google connection expired. Reconnect it in the parent area.",
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toMatch(/SECRET|refresh_token|access_token|COOKIE/);
  });

  test('saved YouTube login that stopped working -> login alert', async () => {
    seedKid(5, 'Weston');
    writeSession(5);
    syncStatus.setHistory(5, 'expired', 'The history page showed no entries (logged out?)');
    const [w] = (await getStatus()).profiles;
    expect(w.history.state).toBe('expired');
    expect(w.alert).toBe("Weston's YouTube login expired. Log in again to keep their history in sync.");
  });

  test('session file deleted after it used to work -> alert', async () => {
    seedKid(5, 'Weston');
    syncStatus.setHistory(5, 'ok');                  // worked once, file now gone
    const [w] = (await getStatus()).profiles;
    expect(w.history.state).toBe('no_session');
    expect(w.alert).toMatch(/YouTube login expired/);
  });

  test('both broken -> one sentence', async () => {
    seedKid(5, 'Weston', { token: true });
    writeSession(5);
    syncStatus.setHistory(5, 'expired', 'x');
    syncStatus.noteGoogleError(5, invalidGrant());
    const [w] = (await getStatus()).profiles;
    expect(w.alert).toBe("Weston's YouTube login and Google connection expired. Log in again and reconnect Google in the parent area.");
  });

  describe('no alert', () => {
    test('never set up: no token and no session', async () => {
      seedKid(6, 'Emery');
      const [e] = (await getStatus()).profiles;
      expect(e.google.state).toBe('not_connected');
      expect(e.history.state).toBe('no_session');
      expect(e.alert).toBeNull();
    });

    test('forbidden (supervised account) while the history login works', async () => {
      seedKid(5, 'Weston', { token: true });
      writeSession(5);
      syncStatus.noteGoogleError(5, forbidden());
      syncStatus.setHistory(5, 'ok');
      const [w] = (await getStatus()).profiles;
      expect(w.google.state).toBe('forbidden');
      expect(w.history.state).toBe('ok');
      expect(w.alert).toBeNull();
    });

    test('everything ok', async () => {
      seedKid(5, 'Weston', { token: true });
      writeSession(5);
      syncStatus.setGoogle(5, 'ok');
      syncStatus.setHistory(5, 'ok');
      const [w] = (await getStatus()).profiles;
      expect(w.alert).toBeNull();
    });

    test('a fresh login saved after the expired check clears the alert until tonight', async () => {
      seedKid(5, 'Weston');
      syncStatus.setHistory(5, 'expired', 'x', new Date(Date.now() - 3600e3).toISOString());
      writeSession(5, new Date());                    // logged in again just now
      const [w] = (await getStatus()).profiles;
      expect(w.history.state).toBeNull();
      expect(w.alert).toBeNull();
    });

    test('a disconnected Google account is not an alert', async () => {
      seedKid(5, 'Weston');                             // token removed by the parent
      syncStatus.setGoogle(5, 'ok');
      const [w] = (await getStatus()).profiles;
      expect(w.google.state).toBe('not_connected');
      expect(w.alert).toBeNull();
    });
  });

  test('forbidden with no history login at all is an alert', async () => {
    seedKid(5, 'Weston', { token: true });
    syncStatus.noteGoogleError(5, forbidden());
    const [w] = (await getStatus()).profiles;
    expect(w.alert).toMatch(/^Weston's YouTube isn't syncing/);
  });
});
