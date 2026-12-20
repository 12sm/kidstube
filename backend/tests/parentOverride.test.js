// backend/tests/parentOverride.test.js
// Parent override from the kid's blocked screen: passcode-checked, per child,
// authoritative over the LLM gate, the rules fingerprint and the nightly.
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const reviewGate = require('../src/reviewGate');
const cron = require('../src/cron');
const { parentOverrideRouter, adminOverrideHandler, createLimiter, passcodeMatches } = require('../src/parentOverride');

const PASS = 'hunter2-parent';

let db;
beforeAll(() => { db = setupTestDb(); reviewGate.ensureSchema(db); });
afterEach(() => {
  db.getDb().prepare('DELETE FROM video_reviews').run();
  db.getDb().prepare('DELETE FROM parent_override_log').run();
  teardownTestDb(db);
});

const approve = jest.fn(async () => ({ approved: true, reason: null, tags: [] }));
const reject  = jest.fn(async () => ({ approved: false, reason: 'scary monster', tags: [] }));
beforeEach(() => { approve.mockClear(); reject.mockClear(); });

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.saveChildProfile(5, 'Weston is an 8-year-old second grader who loves space.');
  db.saveChildProfile(6, 'Emery is nearly 5, Pre-K. Loves gaming and pets.');
  db.seedDefaultSafetyNotes();
}
function seedBlocked(id = 'v1') {
  seedVideo(db, { video_id: id, title: 'Monster Truck Mayhem' });
  reviewGate.saveVerdict(db, { videoId: id, profileId: 5, verdict: 'rejected', reason: 'scary monster' });
  reviewGate.saveVerdict(db, { videoId: id, profileId: 6, verdict: 'rejected', reason: 'scary monster' });
}

describe('setParentOverride / play gate', () => {
  test('allows for that child only; the other child stays blocked', async () => {
    seedFamily(); seedBlocked();
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 5, verdict: 'approved', source: 'kid_screen' });

    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: reject })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    expect(reject).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();

    const row = reviewGate.getVerdict(db, 'v1', 5);
    expect(row).toMatchObject({ verdict: 'approved', reason: 'Parent override', profile_source: 'parent', parent_override: 1 });
    expect(reviewGate.getVerdict(db, 'v1', 6)).toMatchObject({ verdict: 'rejected', parent_override: 0 });
    expect(db.getVideoById('v1').status).toBe('approved'); // global status untouched
  });

  test('survives a rules-fingerprint change (no re-check)', async () => {
    seedFamily(); seedBlocked();
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 5, verdict: 'approved', source: 'kid_screen' });
    db.saveSafetyNotes(5, db.DEFAULT_SAFETY_NOTES[5] + ' No monster trucks.');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: reject })).toEqual({ playable: true });
    expect(reject).not.toHaveBeenCalled();
  });

  test('LLM saves, forced re-reviews and the nightly never overwrite it', async () => {
    seedFamily(); seedBlocked();
    db.getDb().prepare("UPDATE videos SET needs_llm_review = 1, discovery_source = 'search' WHERE video_id = 'v1'").run();
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 5, verdict: 'approved', source: 'kid_screen' });

    reviewGate.saveVerdict(db, { videoId: 'v1', profileId: 5, verdict: 'rejected', reason: 'llm again' });
    expect(reviewGate.getVerdict(db, 'v1', 5)).toMatchObject({ verdict: 'approved', parent_override: 1 });

    const forced = await reviewGate.reviewForProfile(db, db.getVideoById('v1'), 5, { force: true, review: reject });
    expect(forced.verdict).toBe('approved');
    expect(reject).not.toHaveBeenCalled();

    await cron.reviewPendingImports({ rejected: 0 }, { review: reject, delayMs: 0 });
    expect(reviewGate.getVerdict(db, 'v1', 5)).toMatchObject({ verdict: 'approved', parent_override: 1 });
    // Not rejected for every child any more, so the nightly doesn't reject it globally.
    expect(db.getVideoById('v1').status).toBe('approved');
    expect(await reviewGate.checkPlayable(db, 'v1', 5)).toEqual({ playable: true });
  });

  test('an allow on a globally rejected video approves it globally; the other kid still gets his own check', async () => {
    seedFamily(); seedVideo(db, { video_id: 'v2', status: 'rejected' });
    expect(await reviewGate.checkPlayable(db, 'v2', 5)).toEqual({ playable: false, reason: 'not_approved' });
    reviewGate.setParentOverride(db, { videoId: 'v2', profileId: 5, verdict: 'approved', source: 'kid_screen' });
    expect(db.getVideoById('v2').status).toBe('approved');
    expect(await reviewGate.checkPlayable(db, 'v2', 5, { review: reject })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v2', 6, { review: reject })).toEqual({ playable: false, reason: 'rejected' });
    expect(reject).toHaveBeenCalledTimes(1); // only Emery's lazy check
  });

  test('hand-written profile_source=parent rows with an old fingerprint are authoritative', async () => {
    seedFamily(); seedVideo(db, { video_id: 'gd1' });
    db.getDb().prepare(`
      INSERT INTO video_reviews (video_id, profile_id, verdict, reason, profile_source, prompt_version, rules_fp)
      VALUES ('gd1', 6, 'approved', 'Parent override: GD level', 'parent', 'gate-v2', 'gate-v2:50ca9c4d7bca6563')
    `).run();
    const row = reviewGate.getVerdict(db, 'gd1', 6);
    expect(row.parent_override).toBe(0); // written by hand, before the flag existed
    expect(reviewGate.isCurrent(db, row, 6)).toBe(true);
    expect(await reviewGate.checkPlayable(db, 'gd1', 6, { review: reject })).toEqual({ playable: true });
    expect((await reviewGate.reviewForProfile(db, db.getVideoById('gd1'), 6, { force: true, review: reject })).verdict).toBe('approved');
    reviewGate.saveVerdict(db, { videoId: 'gd1', profileId: 6, verdict: 'rejected', reason: 'llm' });
    expect(reviewGate.getVerdict(db, 'gd1', 6)).toMatchObject({ verdict: 'approved', reason: 'Parent override: GD level' });
    expect(reviewGate.hideRejectedFor(db, 6, [{ video_id: 'gd1' }])).toHaveLength(1);
    expect(reject).not.toHaveBeenCalled();

    // On startup, ensureSchema flags them so they're plain overrides from then on.
    reviewGate.ensureSchema(db);
    expect(reviewGate.getVerdict(db, 'gd1', 6).parent_override).toBe(1);
  });

  test('every override is logged with who/when/video/kid', () => {
    seedFamily(); seedBlocked();
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 6, verdict: 'approved', source: 'kid_screen', ip: '10.0.0.9', userAgent: 'iPad' });
    const [log] = reviewGate.listParentOverrides(db);
    expect(log).toMatchObject({
      video_id: 'v1', profile_id: 6, profile_name: 'Emery', verdict: 'approved', source: 'kid_screen',
      previous_verdict: 'rejected', previous_reason: 'scary monster', ip: '10.0.0.9', user_agent: 'iPad',
      title: 'Monster Truck Mayhem',
    });
    expect(log.created_at).toBeTruthy();
  });

  test('blocked card (shown before any passcode) has title, thumbnail and that kid\'s reason', () => {
    seedFamily(); seedBlocked();
    reviewGate.saveVerdict(db, { videoId: 'v1', profileId: 6, verdict: 'rejected', reason: 'too intense for 5' });
    expect(reviewGate.blockedCard(db, 'v1', 5)).toMatchObject({ video_id: 'v1', title: 'Monster Truck Mayhem', reason: 'scary monster' });
    expect(reviewGate.blockedCard(db, 'v1', 6).reason).toBe('too intense for 5');
    expect(reviewGate.blockedCard(db, 'missing', 5)).toBeNull();
    // Cached raw reasons are cleaned for the kid; the parent sees the raw one after the passcode.
    reviewGate.saveVerdict(db, { videoId: 'v1', profileId: 5, verdict: 'rejected', reason: 'streamer screams "shit" a lot' });
    expect(reviewGate.blockedCard(db, 'v1', 5).reason).toBe('Blocked for use of expletives.');
    expect(reviewGate.describeBlock(db, 'v1', 5)).toBe('streamer screams "shit" a lot');
  });

  test('describeBlock gives the stored reason for that child', () => {
    seedFamily(); seedBlocked();
    reviewGate.saveVerdict(db, { videoId: 'v1', profileId: 6, verdict: 'rejected', reason: 'too intense for 5' });
    expect(reviewGate.describeBlock(db, 'v1', 5)).toBe('scary monster');
    expect(reviewGate.describeBlock(db, 'v1', 6)).toBe('too intense for 5');
  });
});

// ── HTTP routes ──────────────────────────────────────────────────────────────

function startApp({ passcode = PASS, limiter, globalLimiter } = {}) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/parent', parentOverrideRouter({ db, getPasscode: () => passcode, limiter, globalLimiter }));
  app.post('/api/admin/override/:videoId', adminOverrideHandler({ db }));
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}
async function post(server, path, body, headers = {}) {
  const { port } = server.address();
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie') };
}
async function get(server, path, headers = {}) {
  const { port } = server.address();
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  return { status: r.status, body: await r.json() };
}
const cookieOf = (setCookie) => setCookie.split(';')[0];

describe('parent routes', () => {
  let server;
  afterEach(() => new Promise(r => (server ? server.close(r) : r())));

  test('wrong passcode → 401, no parent session, nothing unlocked', async () => {
    seedFamily(); seedBlocked();
    server = await startApp();
    const r = await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: 'nope' });
    expect(r.status).toBe(401);
    expect(r.cookie).toBeNull();
    expect(r.body).not.toHaveProperty('kid_name');
    expect(r.body.tries_left).toBe(4);
  });

  test('right passcode → reason for that kid; allow → plays for him only, logged', async () => {
    seedFamily(); seedBlocked();
    server = await startApp();
    const u = await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: PASS });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ kid_name: 'Weston', reason: 'scary monster', video_title: 'Monster Truck Mayhem' });
    expect(u.body).not.toHaveProperty('passcode');

    const o = await post(server, '/api/parent/override/v1', { profile_id: 5, passcode: PASS });
    expect(o).toMatchObject({ status: 200, body: { ok: true, playable: true } });
    expect(o.cookie).toMatch(/parent_session=;/); // session ends after the decision
    expect(await reviewGate.checkPlayable(db, 'v1', 5)).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 6)).toEqual({ playable: false, reason: 'rejected' });
    expect(reviewGate.listParentOverrides(db)[0]).toMatchObject({ video_id: 'v1', profile_id: 5, source: 'kid_screen' });
  });

  test('override endpoint checks the passcode itself', async () => {
    seedFamily(); seedBlocked();
    server = await startApp();
    const o = await post(server, '/api/parent/override/v1', { profile_id: 5, passcode: 'guess' });
    expect(o.status).toBe(401);
    expect(reviewGate.getVerdict(db, 'v1', 5).verdict).toBe('rejected');
    expect(reviewGate.listParentOverrides(db)).toHaveLength(0);
  });

  test('locks out after 5 wrong tries, even for the right passcode, then recovers', async () => {
    seedFamily(); seedBlocked();
    let t = 1_000_000;
    server = await startApp({ limiter: createLimiter({ now: () => t }) });
    for (let i = 0; i < 4; i++) {
      expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: `x${i}` })).status).toBe(401);
    }
    const fifth = await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: 'x4' });
    expect(fifth.status).toBe(429);
    expect(fifth.body.retry_after_seconds).toBeGreaterThan(0);
    const locked = await post(server, '/api/parent/override/v1', { profile_id: 5, passcode: PASS });
    expect(locked.status).toBe(429);
    expect(reviewGate.getVerdict(db, 'v1', 5).verdict).toBe('rejected');

    t += 5 * 60 * 1000 + 1;
    expect((await post(server, '/api/parent/override/v1', { profile_id: 5, passcode: PASS })).status).toBe(200);
  });

  test('no passcode configured → 503; bad input → 400; unknown video → 404', async () => {
    seedFamily(); seedBlocked();
    server = await startApp({ passcode: '' });
    expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: 'anything' })).status).toBe(503);
    server.close();
    server = await startApp();
    expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5 })).status).toBe(400);
    expect((await post(server, '/api/parent/unlock/nope', { profile_id: 5, passcode: PASS })).status).toBe(404);
  });

  test('preview needs the short-lived parent session from a correct passcode, scoped to that video and kid', async () => {
    seedFamily(); seedBlocked('gdGrief0001'); seedVideo(db, { video_id: 'otherVid01' });
    server = await startApp();
    expect((await get(server, '/api/parent/preview/gdGrief0001?profile_id=5')).status).toBe(401);

    const u = await post(server, '/api/parent/unlock/gdGrief0001', { profile_id: 5, passcode: PASS });
    expect(u.cookie).toMatch(/^parent_session=/);
    expect(u.cookie).toMatch(/HttpOnly/i);
    expect(u.cookie).toMatch(/Path=\/api\/parent/);
    expect(u.cookie).toMatch(/Max-Age=300/);
    const c = { Cookie: cookieOf(u.cookie) };

    const p = await get(server, '/api/parent/preview/gdGrief0001?profile_id=5', c);
    expect(p.status).toBe(200);
    expect(p.body.embed_url).toContain('/embed/gdGrief0001');
    expect((await get(server, '/api/parent/preview/otherVid01?profile_id=5', c)).status).toBe(401);
    expect((await get(server, '/api/parent/preview/gdGrief0001?profile_id=6', c)).status).toBe(401);

    // A wrong passcode never gets a session.
    const bad = await post(server, '/api/parent/unlock/gdGrief0001', { profile_id: 5, passcode: 'nope' });
    expect(bad.cookie).toBeNull();

    // Expired or forged sessions are refused.
    const secret = `${process.env.JWT_SECRET || 'fallback_secret'}:parent-preview`;
    const expired = jwt.sign({ parent: true, v: 'gdGrief0001', p: 5, exp: Math.floor(Date.now() / 1000) - 10 }, secret);
    expect((await get(server, '/api/parent/preview/gdGrief0001?profile_id=5', { Cookie: `parent_session=${expired}` })).status).toBe(401);
    const forged = jwt.sign({ parent: true, v: 'gdGrief0001', p: 5 }, 'guess');
    expect((await get(server, '/api/parent/preview/gdGrief0001?profile_id=5', { Cookie: `parent_session=${forged}` })).status).toBe(401);

    // Lock clears it; previewing records no kid watch.
    const l = await post(server, '/api/parent/lock', {});
    expect(l.cookie).toMatch(/parent_session=;/);
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM watch_history').get().n).toBe(0);
    expect(reviewGate.getVerdict(db, 'gdGrief0001', 5).verdict).toBe('rejected');
  });

  test('lockout is per device (X-Real-IP from nginx), with a global cap behind it', async () => {
    seedFamily(); seedBlocked();
    server = await startApp();
    const A = { 'X-Real-IP': '10.0.0.1' };
    for (let i = 0; i < 5; i++) await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: 'x' }, A);
    expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: PASS }, A)).status).toBe(429);
    // Another device is not locked out by device A.
    expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: PASS }, { 'X-Real-IP': '10.0.0.2' })).status).toBe(200);

    // Rotating addresses can't buy unlimited guesses: 20 misses locks everyone.
    for (let i = 0; i < 20; i++) {
      await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: 'x' }, { 'X-Real-IP': `10.1.0.${i}` });
    }
    expect((await post(server, '/api/parent/unlock/v1', { profile_id: 5, passcode: PASS }, { 'X-Real-IP': '10.9.9.9' })).status).toBe(429);
  });

  test('admin override with profile_id is per kid; without it, every kid agrees with the global status', async () => {
    seedFamily(); seedBlocked();
    server = await startApp();
    expect((await post(server, '/api/admin/override/v1', { action: 'approve', profile_id: 6 })).body).toMatchObject({ scope: 'profile' });
    expect(await reviewGate.checkPlayable(db, 'v1', 6)).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 5)).toEqual({ playable: false, reason: 'rejected' });

    expect((await post(server, '/api/admin/override/v1', { action: 'reject' })).body).toMatchObject({ scope: 'all' });
    expect(db.getVideoById('v1').status).toBe('rejected');
    expect(await reviewGate.checkPlayable(db, 'v1', 6)).toEqual({ playable: false, reason: 'rejected' });

    await post(server, '/api/admin/override/v1', { action: 'approve' });
    expect(db.getVideoById('v1').status).toBe('approved');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: reject })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: reject })).toEqual({ playable: true });
    expect(reject).not.toHaveBeenCalled();
    expect(reviewGate.listParentOverrides(db).filter(l => l.source === 'admin')).toHaveLength(5);
  });
});

test('review prompt knows Geometry Dash vocabulary (no prompt version bump)', () => {
  const llm = require('../src/llm');
  for (const strict of [true, false]) {
    const p = llm.buildSystemPrompt('Emery is 5 and loves Geometry Dash.', { strict });
    for (const w of ['Grief', 'Tidal Wave', 'Slaughterhouse', 'Bloodbath', 'DaBaby', 'extreme demon', 'dies at 99%', 'verified', 'top 1']) {
      expect(p).toContain(w);
    }
    expect(p).toMatch(/Do not reject a Geometry Dash video because of those words alone/);
    expect(p).toMatch(/Verity/);
    expect(p).toMatch(/swearing/);
    expect(p).toMatch(/brainrot/);
  }
  expect(reviewGate.PROMPT_VERSION).toBe('gate-v2');
});

test('passcodeMatches', () => {
  expect(passcodeMatches('abc', 'abc')).toBe(true);
  expect(passcodeMatches('abd', 'abc')).toBe(false);
  expect(passcodeMatches('', 'abc')).toBe(false);
  expect(passcodeMatches('abc', '')).toBe(false);
  expect(passcodeMatches(undefined, 'abc')).toBe(false);
});
