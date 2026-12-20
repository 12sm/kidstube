// backend/tests/lazyPlayGate.test.js
// Play-time check: each video is checked at most once per child per rules
// version (gate version + that child's safety notes). No bulk path.
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const reviewGate = require('../src/reviewGate');
const cron = require('../src/cron');

const EMERY = 'Emery is nearly 5, Pre-K. Loves gaming and pets.';
const WESTON = 'Weston is an 8-year-old second grader who loves space.';

let db;
beforeAll(() => { db = setupTestDb(); reviewGate.ensureSchema(db); });
afterEach(() => {
  db.getDb().prepare('DELETE FROM video_reviews').run();
  teardownTestDb(db);
});

const approve = jest.fn(async () => ({ approved: true, reason: null, tags: ['space'] }));
const reject  = jest.fn(async () => ({ approved: false, reason: 'jump scare', tags: [] }));
const boom    = jest.fn(async () => { throw new Error('LLM review timed out after 8000ms'); });
beforeEach(() => { approve.mockClear(); reject.mockClear(); boom.mockClear(); });

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.saveChildProfile(5, WESTON);
  db.saveChildProfile(6, EMERY);
  db.seedDefaultSafetyNotes();
}
function seedSearch(id) {
  seedVideo(db, { video_id: id });
  db.getDb().prepare("UPDATE videos SET discovery_source = 'search' WHERE video_id = ?").run(id);
}
const fp = (pid) => reviewGate.rulesFingerprint(db, pid);

describe('rules fingerprint', () => {
  test('per child, changes when that child\'s safety notes change, not with the profile text', () => {
    seedFamily();
    const e = fp(6), w = fp(5);
    expect(e).not.toBe(w);
    expect(e).toMatch(/^gate-v2:[0-9a-f]{16}$/);
    db.saveChildProfile(6, 'Weekly rewrite: Emery is nearly 5 and loves PvP.', 'consolidation');
    expect(fp(6)).toBe(e);
    db.saveSafetyNotes(6, db.DEFAULT_SAFETY_NOTES[6] + ' No sharks.');
    expect(fp(6)).not.toBe(e);
    expect(fp(5)).toBe(w);
  });
});

describe('lazy play-time check', () => {
  test('missing verdict → one check, cached with the current fingerprint; next play makes no call', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'ch1v' });
    expect(await reviewGate.checkPlayable(db, 'ch1v', 6, { review: approve })).toEqual({ playable: true });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(reviewGate.getVerdict(db, 'ch1v', 6).rules_fp).toBe(fp(6));
    expect(await reviewGate.checkPlayable(db, 'ch1v', 6, { review: boom })).toEqual({ playable: true });
    expect(boom).not.toHaveBeenCalled();
  });

  test('checked separately per child', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'v' });
    await reviewGate.checkPlayable(db, 'v', 6, { review: approve });
    await reviewGate.checkPlayable(db, 'v', 5, { review: approve });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls.map(c => c[1].safetyNotes)).toEqual([db.DEFAULT_SAFETY_NOTES[6], db.DEFAULT_SAFETY_NOTES[5]]);
  });

  test('a current rejection blocks a channel video with no LLM call', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'v' });
    reviewGate.saveVerdict(db, { videoId: 'v', profileId: 6, verdict: 'rejected', reason: 'jump scare' });
    expect(await reviewGate.checkPlayable(db, 'v', 6, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    expect(approve).not.toHaveBeenCalled();
  });

  test('stale verdicts (old gate-v1 / no fingerprint) are re-checked once, either way', async () => {
    seedFamily();
    seedSearch('s');
    reviewGate.saveVerdict(db, { videoId: 's', profileId: 6, verdict: 'approved', rulesFp: null });
    db.getDb().prepare("UPDATE video_reviews SET prompt_version = 'gate-v1' WHERE video_id = 's'").run();
    expect(await reviewGate.checkPlayable(db, 's', 6, { review: reject })).toEqual({ playable: false, reason: 'rejected' });
    expect(reject.mock.calls[0][1]).toMatchObject({ strict: true });
    expect(reviewGate.getVerdict(db, 's', 6)).toMatchObject({ verdict: 'rejected', rules_fp: fp(6), prompt_version: 'gate-v2' });
    expect(await reviewGate.checkPlayable(db, 's', 6, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    expect(approve).not.toHaveBeenCalled();
  });

  test('a parent editing the safety notes makes that child\'s verdicts stale (re-checked lazily)', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'v' });
    await reviewGate.checkPlayable(db, 'v', 6, { review: approve });
    await reviewGate.checkPlayable(db, 'v', 5, { review: approve });
    approve.mockClear();
    db.saveSafetyNotes(6, 'No sharks.');
    expect(await reviewGate.checkPlayable(db, 'v', 6, { review: reject })).toEqual({ playable: false, reason: 'rejected' });
    expect(await reviewGate.checkPlayable(db, 'v', 5, { review: reject })).toEqual({ playable: true });
    expect(reject).toHaveBeenCalledTimes(1);
  });

  test('errors fail closed and are not cached', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'v' });
    expect(await reviewGate.checkPlayable(db, 'v', 6, { review: boom })).toEqual({ playable: false, reason: 'review_failed' });
    expect(reviewGate.getVerdict(db, 'v', 6)).toBeNull();
  });

  test('concurrent plays of the same video share one check', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'v' });
    const r = await Promise.all([1, 2, 3].map(() => reviewGate.checkPlayable(db, 'v', 6, { review: approve })));
    expect(r.every(x => x.playable)).toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
  });
});

describe('migration stamps verdicts that already included the notes', () => {
  test('gate-v2 verdicts written after the notes were set count as current; older ones do not', () => {
    seedFamily();
    const raw = db.getDb();
    raw.prepare("UPDATE child_profiles SET safety_notes_updated_at = '2026-10-11 12:00:00'").run();
    const ins = raw.prepare("INSERT INTO video_reviews (video_id, profile_id, verdict, prompt_version, reviewed_at) VALUES (?, 6, 'approved', ?, ?)");
    ins.run('after', 'gate-v2', '2026-10-11 13:00:00');
    ins.run('before', 'gate-v2', '2026-10-11 11:00:00');
    ins.run('old', 'gate-v1', '2026-10-11 13:00:00');
    raw.exec('ALTER TABLE video_reviews DROP COLUMN rules_fp');
    reviewGate.ensureSchema(db);
    const get = (id) => reviewGate.getVerdict(db, id, 6).rules_fp;
    expect(get('after')).toBe(fp(6));
    expect(get('before')).toBeNull();
    expect(get('old')).toBeNull();
  });
});

describe('nightly channel review caches its verdict for the child', () => {
  test('so that child\'s first play needs no second check', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'n', status: 'pending' });
    await cron.llmReviewChannelVideo(db.getVideoById('n'), 6, {}, { calls: 0, cap: 5 }, {}, { runLlmCheck: approve });
    expect(reviewGate.getVerdict(db, 'n', 6)).toMatchObject({ verdict: 'approved', rules_fp: fp(6) });
    expect(await reviewGate.checkPlayable(db, 'n', 6, { review: boom })).toEqual({ playable: true });
    expect(boom).not.toHaveBeenCalled();
  });
});

describe('suggestions', () => {
  test('never a video rejected for this child; prefers current approvals', () => {
    seedFamily();
    for (const id of ['blocked', 'rejectedForEmery', 'fresh', 'checked']) seedVideo(db, { video_id: id });
    for (const id of ['blocked', 'rejectedForEmery', 'fresh', 'checked']) db.insertVideoTags(id, ['space']);
    reviewGate.saveVerdict(db, { videoId: 'rejectedForEmery', profileId: 6, verdict: 'rejected' });
    reviewGate.saveVerdict(db, { videoId: 'checked', profileId: 6, verdict: 'approved' });
    for (let i = 0; i < 10; i++) {
      expect(reviewGate.findSuggestion(db, 'blocked', 6).video_id).toBe('checked');
    }
    reviewGate.saveVerdict(db, { videoId: 'checked', profileId: 6, verdict: 'rejected' });
    expect(reviewGate.findSuggestion(db, 'blocked', 6).video_id).toBe('fresh');
  });

  test('isPlayableCached requires a current approval for every source', () => {
    seedFamily();
    seedVideo(db, { video_id: 'c' });
    expect(reviewGate.isPlayableCached(db, db.getVideoById('c'), 6)).toBe(false);
    reviewGate.saveVerdict(db, { videoId: 'c', profileId: 6, verdict: 'approved' });
    expect(reviewGate.isPlayableCached(db, db.getVideoById('c'), 6)).toBe(true);
    db.saveSafetyNotes(6, 'changed');
    expect(reviewGate.isPlayableCached(db, db.getVideoById('c'), 6)).toBe(false);
  });
});
