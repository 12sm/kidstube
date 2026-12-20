// backend/tests/safetyGaps.test.js
// 1. Over the nightly LLM cap, channel videos stay pending (never approved unchecked)
//    and are reviewed by a later run.
// 2. runLlmCheck fails closed (error/timeout/missing key/unparseable = not approved).
// 3. Parent safety notes survive the weekly rewrite and reach every review prompt.

const mockCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })));

const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const reviewGate = require('../src/reviewGate');
const llm = require('../src/llm');
const cron = require('../src/cron');
const { runWeeklyConsolidationPass } = require('../src/insights');

const EMERY = 'Emery is nearly 5, Pre-K. Loves gaming and pets.';
const WESTON = 'Weston is an 8-year-old second grader who loves space.';

let db;
const savedKey = process.env.ANTHROPIC_API_KEY;
beforeAll(() => { db = setupTestDb(); reviewGate.ensureSchema(db); });
beforeEach(() => { mockCreate.mockReset(); process.env.ANTHROPIC_API_KEY = 'sk-test-real-looking'; });
afterEach(() => {
  db.getDb().prepare('DELETE FROM video_reviews').run();
  teardownTestDb(db);
});
afterAll(() => { process.env.ANTHROPIC_API_KEY = savedKey; });

function seedFamily({ notes = true } = {}) {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
  db.saveChildProfile(5, WESTON);
  db.saveChildProfile(6, EMERY);
  if (notes) db.seedDefaultSafetyNotes();
}

function seedPending(id, { channel = 'ch1', title = 'A pending video' } = {}) {
  seedVideo(db, { video_id: id, channel_id: channel, title, status: 'pending' });
}

const status = (id) => db.getVideoById(id).status;

// ── 2. runLlmCheck fails closed ─────────────────────────────────────────────

describe('runLlmCheck fails closed', () => {
  const video = { video_id: 'v', title: 'Some video', description: '', transcript: '' };

  test('API error → not approved, error set', async () => {
    mockCreate.mockRejectedValue(new Error('529 overloaded'));
    const r = await llm.runLlmCheck(video, { maxRetries: 0 });
    expect(r.approved).toBe(false);
    expect(r.error).toMatch(/overloaded/);
  });

  test('missing or placeholder key → not approved, no API call', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(await llm.runLlmCheck(video)).toMatchObject({ approved: false, error: expect.any(String) });
    process.env.ANTHROPIC_API_KEY = 'placeholder';
    expect(await llm.runLlmCheck(video)).toMatchObject({ approved: false, error: expect.any(String) });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test('unparseable or verdict-less reply → not approved', async () => {
    mockCreate.mockResolvedValue({ content: [{ text: 'Looks fine to me!' }] });
    expect(await llm.runLlmCheck(video)).toMatchObject({ approved: false, error: expect.any(String) });
    mockCreate.mockResolvedValue({ content: [{ text: '{"reason":"x"}' }] });
    expect(await llm.runLlmCheck(video)).toMatchObject({ approved: false, error: expect.any(String) });
    mockCreate.mockResolvedValue({ content: [] });
    expect(await llm.runLlmCheck(video)).toMatchObject({ approved: false, error: expect.any(String) });
  });

  test('timeout → not approved', async () => {
    mockCreate.mockImplementation(() => new Promise(() => {}));
    const r = await llm.runLlmCheck(video, { timeoutMs: 20 });
    expect(r).toMatchObject({ approved: false, error: expect.stringMatching(/timed out/) });
  });

  test('a clear verdict still comes through', async () => {
    mockCreate.mockResolvedValue({ content: [{ text: '{"approved":true,"tags":["space"]}' }] });
    const r = await llm.runLlmCheck(video);
    expect(r.approved).toBe(true);
    expect(r.error).toBeUndefined();
  });
});

// ── 1. LLM cap / errors leave channel videos pending ───────────────────────

describe('channel-video review never approves unchecked', () => {
  const approve = jest.fn(async () => ({ approved: true, reason: null, tags: ['space'] }));
  const reject  = jest.fn(async () => ({ approved: false, reason: 'scary', tags: [] }));
  const failed  = jest.fn(async () => ({ approved: false, reason: null, tags: [], error: 'timeout' }));
  beforeEach(() => { approve.mockClear(); reject.mockClear(); failed.mockClear(); });

  test('cap reached → stays pending, LLM not called', async () => {
    seedFamily();
    seedPending('v1');
    const stats = { approved: 0, rejected: 0 };
    const state = { calls: 300, cap: 300 };
    const out = await cron.llmReviewChannelVideo(db.getVideoById('v1'), 6, stats, state, {}, { runLlmCheck: approve });
    expect(out).toBe('deferred');
    expect(status('v1')).toBe('pending');
    expect(approve).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ approved: 0, deferred: 1 });
  });

  test('no LLM budget at all → stays pending', async () => {
    seedFamily();
    seedPending('v1');
    expect(await cron.llmReviewChannelVideo(db.getVideoById('v1'), 6, {}, null, {}, { runLlmCheck: approve })).toBe('deferred');
    expect(status('v1')).toBe('pending');
  });

  test('LLM error → stays pending (not approved, not rejected)', async () => {
    seedFamily();
    seedPending('v1');
    const out = await cron.llmReviewChannelVideo(db.getVideoById('v1'), 6, {}, { calls: 0, cap: 300 }, {}, { runLlmCheck: failed });
    expect(out).toBe('deferred');
    expect(status('v1')).toBe('pending');
  });

  test('approved / rejected verdicts are applied', async () => {
    seedFamily();
    seedPending('ok'); seedPending('bad');
    const state = { calls: 0, cap: 300 };
    expect(await cron.llmReviewChannelVideo(db.getVideoById('ok'), 6, {}, state, {}, { runLlmCheck: approve })).toBe('approved');
    expect(await cron.llmReviewChannelVideo(db.getVideoById('bad'), 6, { rejected: 0 }, state, {}, { runLlmCheck: reject })).toBe('rejected');
    expect(status('ok')).toBe('approved');
    expect(status('bad')).toBe('rejected');
    expect(state.calls).toBe(2);
  });

  test("the review prompt gets the child's safety notes", async () => {
    seedFamily();
    seedPending('v1');
    await cron.llmReviewChannelVideo(db.getVideoById('v1'), 6, {}, { calls: 0, cap: 5 }, {}, { runLlmCheck: approve });
    expect(approve.mock.calls[0][1]).toMatchObject({ childProfile: EMERY, age: 5, safetyNotes: db.DEFAULT_SAFETY_NOTES[6] });
  });

  test('a later run reviews pending videos, within its own cap', async () => {
    seedFamily();
    ['p1', 'p2', 'p3'].forEach(id => seedPending(id));
    const state = { calls: 0, cap: 2 };
    const r = await cron.reviewPendingChannelVideos({ approved: 0, rejected: 0 }, state, { runLlmCheck: approve });
    expect(r).toMatchObject({ reviewed: 2, remaining: 1 });
    expect(['p1', 'p2', 'p3'].map(status).sort()).toEqual(['approved', 'approved', 'pending']);

    await cron.reviewPendingChannelVideos({ approved: 0, rejected: 0 }, { calls: 0, cap: 2 }, { runLlmCheck: approve });
    expect(['p1', 'p2', 'p3'].map(status)).toEqual(['approved', 'approved', 'approved']);
  });

  test("pending videos are judged for the youngest child who whitelists the channel", async () => {
    seedFamily();
    db.upsertChannel({ channel_id: 'shared', profile_id: 5, channel_name: 'S', thumbnail_url: null, whitelisted: 1 });
    db.upsertChannel({ channel_id: 'shared', profile_id: 6, channel_name: 'S', thumbnail_url: null, whitelisted: 1 });
    db.upsertChannel({ channel_id: 'westonOnly', profile_id: 5, channel_name: 'W', thumbnail_url: null, whitelisted: 1 });
    seedPending('s', { channel: 'shared' });
    seedPending('w', { channel: 'westonOnly' });
    await cron.reviewPendingChannelVideos({ approved: 0, rejected: 0 }, { calls: 0, cap: 10 }, { runLlmCheck: approve });
    const byTitle = Object.fromEntries(approve.mock.calls.map(([v, o]) => [v.video_id, o]));
    expect(byTitle.s).toMatchObject({ age: 5, safetyNotes: db.DEFAULT_SAFETY_NOTES[6] });
    expect(byTitle.w).toMatchObject({ age: 8, safetyNotes: db.DEFAULT_SAFETY_NOTES[5] });
  });

  test('pending review still applies keyword filters without spending LLM budget', async () => {
    seedFamily();
    db.getDb().prepare("INSERT INTO filter_rules (profile_id, rule_type, value) VALUES (NULL, 'keyword_block', 'zombie')").run();
    seedPending('z', { title: 'Zombie attack' });
    const state = { calls: 0, cap: 10 };
    await cron.reviewPendingChannelVideos({ approved: 0, rejected: 0 }, state, { runLlmCheck: approve });
    expect(status('z')).toBe('rejected');
    expect(state.calls).toBe(0);
  });

  test('pending search imports (needs_llm_review) are left to the gate, not this pass', async () => {
    seedFamily();
    seedPending('s1');
    db.getDb().prepare('UPDATE videos SET needs_llm_review = 1 WHERE video_id = ?').run('s1');
    await cron.reviewPendingChannelVideos({}, { calls: 0, cap: 10 }, { runLlmCheck: approve });
    expect(approve).not.toHaveBeenCalled();
    expect(status('s1')).toBe('pending');
  });
});

// ── 3. Parent safety notes ──────────────────────────────────────────────────

describe('parent safety notes', () => {
  test('seeded for Weston (5) and Emery (6), never overwriting parent edits', () => {
    seedFamily({ notes: false });
    db.saveSafetyNotes(5, 'Parent wrote this.');
    expect(db.seedDefaultSafetyNotes()).toEqual([6]);
    expect(db.getSafetyNotes(5)).toBe('Parent wrote this.');
    expect(db.getSafetyNotes(6)).toMatch(/^No scary, horror, creepy or jump-scare content\./);
  });

  test('the migration adds the column and seeds existing profiles once', () => {
    seedFamily({ notes: false });
    const raw = db.getDb();
    raw.exec('ALTER TABLE child_profiles DROP COLUMN safety_notes');
    raw.exec('ALTER TABLE child_profiles DROP COLUMN safety_notes_updated_at');
    db.migrate();
    expect(db.getSafetyNotes(5)).toBe(db.DEFAULT_SAFETY_NOTES[5]);
    expect(db.getSafetyNotes(6)).toBe(db.DEFAULT_SAFETY_NOTES[6]);
    db.saveSafetyNotes(6, 'Edited by parent.');
    db.migrate();
    expect(db.getSafetyNotes(6)).toBe('Edited by parent.');
    expect(db.getChildProfile(6).markdown).toBe(EMERY);
  });

  test('profile saves (manual or consolidation) never touch them', () => {
    seedFamily();
    db.saveChildProfile(6, 'Engagement notes only.', 'consolidation');
    expect(db.getSafetyNotes(6)).toBe(db.DEFAULT_SAFETY_NOTES[6]);
    db.saveChildProfile(6, 'Parent rewrite.', 'parent');
    expect(db.getSafetyNotes(6)).toBe(db.DEFAULT_SAFETY_NOTES[6]);
  });

  test('the weekly consolidation rewrite keeps them', async () => {
    seedFamily();
    db.insertProfileInsight(6, 'Watched lots of gaming', 'test');
    mockCreate.mockResolvedValue({ content: [{ text: 'Emery is nearly 5 and loves PvP gaming (100%).' }] });
    await runWeeklyConsolidationPass();
    expect(db.getChildProfile(6).markdown).toMatch(/PvP gaming/);
    expect(db.getSafetyNotes(6)).toBe(db.DEFAULT_SAFETY_NOTES[6]);
  });

  test('every review prompt includes them as hard rules', () => {
    for (const strict of [false, true]) {
      const p = llm.buildSystemPrompt(EMERY, { strict, safetyNotes: db.DEFAULT_SAFETY_NOTES[6] });
      expect(p).toContain("Parent's safety rules for this child");
      expect(p).toContain(db.DEFAULT_SAFETY_NOTES[6]);
      expect(p).toContain('"parent-rule"');
    }
    // even with no profile text at all
    expect(llm.buildSystemPrompt(null, { safetyNotes: 'No sharks.' })).toContain('No sharks.');
  });

  test('the strict gate passes them through, also via the youngest-child fallback', async () => {
    seedFamily();
    expect(reviewGate.resolveReviewProfile(db, 6).safetyNotes).toBe(db.DEFAULT_SAFETY_NOTES[6]);
    db.saveChildProfile(5, '   ');  // Weston's profile text emptied
    expect(reviewGate.resolveReviewProfile(db, 5)).toMatchObject({ source: 'youngest', safetyNotes: db.DEFAULT_SAFETY_NOTES[5] });

    const review = jest.fn(async () => ({ approved: true, reason: null, tags: [] }));
    seedVideo(db, { video_id: 'sv', title: 'Search hit' });
    db.getDb().prepare("UPDATE videos SET discovery_source = 'search' WHERE video_id = 'sv'").run();
    await reviewGate.reviewForProfile(db, db.getVideoById('sv'), 6, { review });
    expect(review.mock.calls[0][1]).toMatchObject({ safetyNotes: db.DEFAULT_SAFETY_NOTES[6], strict: true });
  });

  test('the real Anthropic call carries them in the system prompt', async () => {
    mockCreate.mockResolvedValue({ content: [{ text: '{"approved":false,"reason":"jump scare","category":"parent-rule"}' }] });
    const r = await llm.runLlmCheck({ title: 'x' }, { childProfile: EMERY, safetyNotes: 'No jump scares.' });
    expect(r).toMatchObject({ approved: false, reason: 'jump scare' });
    expect(mockCreate.mock.calls[0][0].system).toContain('No jump scares.');
  });
});
