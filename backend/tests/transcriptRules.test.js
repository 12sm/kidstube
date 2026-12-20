// backend/tests/transcriptRules.test.js
// Transcript word-count rule (rule_type 'transcript_count'): block a video whose
// transcript says a word stem N or more times, globally or for one child.
const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const reviewGate = require('../src/reviewGate');
const filter = require('../src/filter');
const transcriptRules = require('../src/transcriptRules');

let db;
beforeAll(() => { db = setupTestDb(); reviewGate.ensureSchema(db); });
afterEach(() => {
  db.getDb().prepare('DELETE FROM video_reviews').run();
  db.getDb().prepare('DELETE FROM parent_override_log').run();
  teardownTestDb(db);
});

const approve = jest.fn(async () => ({ approved: true, reason: null, tags: [] }));
beforeEach(() => approve.mockClear());

function seedFamily() {
  seedProfile(db, { id: 5, name: 'Weston' });
  seedProfile(db, { id: 6, name: 'Emery' });
}
function setTranscript(id, text) {
  db.getDb().prepare('UPDATE videos SET transcript = ? WHERE video_id = ?').run(text, id);
}
const stupidRule = (extra = {}) => db.addFilterRule({ rule_type: 'transcript_count', value: 'stupid', threshold: 3, ...extra });

describe('countStem', () => {
  test('counts every form of the word, case-insensitive', () => {
    expect(transcriptRules.countStem('stupid Stupidest STUPIDLY stupidity stupidhead stupider', 'stupid')).toBe(6);
  });
  test('does not count other words that merely share letters', () => {
    expect(transcriptRules.countStem('stupendous stupor unstupid', 'stupid')).toBe(0);
  });
  test('punctuation and apostrophes end the word; each occurrence counts once', () => {
    expect(transcriptRules.countStem("that's stupid, stupid's dog. STUPID!", 'stupid')).toBe(3);
  });
  test('empty transcript counts zero', () => {
    expect(transcriptRules.countStem(null, 'stupid')).toBe(0);
    expect(transcriptRules.countStem('', 'stupid')).toBe(0);
  });
});

describe('rolling auto-captions (each line stored 3 times)', () => {
  const tripled = (...lines) => lines.map(l => `${l} ${l} ${l}`).join(' ');
  test('collapseRepeats drops the repeated copies', () => {
    expect(transcriptRules.collapseRepeats(tripled('you stupid little wave. Go away. Play', 'your own game.')))
      .toBe('you stupid little wave. Go away. Play your own game.');
  });
  test('one spoken "stupid" in a tripled caption line counts once', () => {
    const rules = [{ rule_type: 'transcript_count', value: 'stupid', threshold: 3, profile_id: null }];
    const text = tripled('Look at me. Look at me.', 'You stupid little wave. Go away. Play', 'your own game. Oh no');
    expect(transcriptRules.transcriptHit({ transcript: text }, rules)).toBeNull();
    const three = tripled('that is stupid okay', 'so stupid of me', 'the stupidest thing ever');
    expect(transcriptRules.transcriptHit({ transcript: three }, rules)).toMatchObject({ count: 3 });
  });
  test('a real "stupid stupid stupid" is not collapsed', () => {
    expect(transcriptRules.countStem(transcriptRules.collapseRepeats('he said stupid stupid stupid and left'), 'stupid')).toBe(3);
  });
});

describe('transcriptHit threshold', () => {
  const rules = [{ rule_type: 'transcript_count', value: 'stupid', threshold: 3, profile_id: null }];
  test('2 passes', () => {
    expect(transcriptRules.transcriptHit({ transcript: 'stupid and stupider' }, rules)).toBeNull();
  });
  test('3 blocks, with a parent-readable reason', () => {
    expect(transcriptRules.transcriptHit({ transcript: 'stupid, stupider, stupidest' }, rules))
      .toMatchObject({ reason: 'Said "stupid" 3 times', count: 3 });
  });
  test('reason says the real count', () => {
    expect(transcriptRules.transcriptHit({ transcript: 'stupid stupid stupid stupid' }, rules).reason).toBe('Said "stupid" 4 times');
  });
  test('no transcript never hits', () => {
    expect(transcriptRules.transcriptHit({ transcript: null }, rules)).toBeNull();
  });
  test('runFilterPass applies global transcript rules', () => {
    expect(filter.runFilterPass({ transcript: 'stupid stupid stupid' }, rules)).toEqual({ rejected: true, reason: 'Said "stupid" 3 times' });
    expect(filter.runFilterPass({ transcript: 'stupid stupid' }, rules)).toEqual({ rejected: false });
  });
  test('runFilterPass leaves per-child transcript rules to the per-child gate', () => {
    const perKid = [{ rule_type: 'transcript_count', value: 'stupid', threshold: 3, profile_id: 6 }];
    expect(filter.runFilterPass({ transcript: 'stupid stupid stupid' }, perKid)).toEqual({ rejected: false });
  });
});

describe('rule storage', () => {
  test('addFilterRule stores the threshold; defaults to 3 for transcript_count', () => {
    const r = stupidRule({ threshold: 5 });
    expect(r).toMatchObject({ rule_type: 'transcript_count', value: 'stupid', threshold: 5, profile_id: null });
    const d = db.addFilterRule({ rule_type: 'transcript_count', value: 'dumb' });
    expect(d.threshold).toBe(3);
  });
});

describe('applyToVideo', () => {
  test('global rule rejects the video for everyone with the count as reason', () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'you are stupid, so stupid, the stupidest, stupidly');
    const out = transcriptRules.applyToVideo(db, 'v1');
    expect(out).toMatchObject({ action: 'rejected', reason: 'Said "stupid" 4 times' });
    expect(db.getVideoById('v1')).toMatchObject({ status: 'rejected', rejection_reason: 'Said "stupid" 4 times' });
  });

  test('below threshold leaves it alone; idempotent on re-run', () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'stupid stupid');
    expect(transcriptRules.applyToVideo(db, 'v1').action).toBe('none');
    expect(db.getVideoById('v1').status).toBe('approved');
    setTranscript('v1', 'stupid stupid stupid');
    expect(transcriptRules.applyToVideo(db, 'v1').action).toBe('rejected');
    expect(transcriptRules.applyToVideo(db, 'v1').action).toBe('none');
  });

  test('per-profile rule blocks only that child, global status untouched', async () => {
    seedFamily(); stupidRule({ profile_id: 6 });
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'stupid stupid stupid');
    const out = transcriptRules.applyToVideo(db, 'v1');
    expect(out).toMatchObject({ action: 'per_child', profiles: [6] });
    expect(db.getVideoById('v1').status).toBe('approved');
    expect(reviewGate.getVerdict(db, 'v1', 6)).toMatchObject({ verdict: 'rejected', reason: 'Said "stupid" 3 times' });
    expect(reviewGate.getVerdict(db, 'v1', 5)).toBeNull();
    expect(reviewGate.hideRejectedFor(db, 6, [{ video_id: 'v1' }])).toEqual([]);
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
  });

  test('a parent allow wins: no global reject, the other child is still blocked', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 5, verdict: 'approved', source: 'admin' });
    setTranscript('v1', 'stupid stupid stupid');
    const out = transcriptRules.applyToVideo(db, 'v1');
    expect(out.action).toBe('per_child');
    expect(db.getVideoById('v1').status).toBe('approved');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    expect(reviewGate.getVerdict(db, 'v1', 5)).toMatchObject({ verdict: 'approved', parent_override: 1 });
  });

  test('parent allow after a global transcript reject plays for that child', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'stupid stupid stupid');
    transcriptRules.applyToVideo(db, 'v1');
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 6, verdict: 'approved', source: 'kid_screen' });
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: approve })).toEqual({ playable: true });
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    // and a later re-run doesn't undo the parent's allow
    transcriptRules.applyToVideo(db, 'v1');
    expect(await reviewGate.checkPlayable(db, 'v1', 6, { review: approve })).toEqual({ playable: true });
  });
});

describe('play gate (checkPlayable)', () => {
  test('with a transcript that trips the rule: blocked without an LLM call, reason recorded', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'stupid stupid stupid stupid');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
    expect(approve).not.toHaveBeenCalled();
    expect(reviewGate.describeBlock(db, 'v1', 5)).toContain('Said "stupid" 4 times');
  });

  test('blocks even when an earlier approved verdict is cached (transcript arrived later)', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    reviewGate.saveVerdict(db, { videoId: 'v1', profileId: 5, verdict: 'approved' });
    setTranscript('v1', 'stupid stupid stupid');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: false, reason: 'rejected' });
  });

  test('without a transcript: the normal check runs', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: true });
    expect(approve).toHaveBeenCalledTimes(1);
  });

  test('with a clean transcript: the normal check runs', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'what a stupendous rocket launch');
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: true });
  });

  test('parent override still wins at tap time', async () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    setTranscript('v1', 'stupid stupid stupid');
    reviewGate.setParentOverride(db, { videoId: 'v1', profileId: 5, verdict: 'approved', source: 'kid_screen' });
    expect(await reviewGate.checkPlayable(db, 'v1', 5, { review: approve })).toEqual({ playable: true });
  });
});

describe('storeTranscript', () => {
  test('stores the transcript and blocks an already-approved video that now trips the rule', () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    const out = transcriptRules.storeTranscript(db, 'v1', 'stupid stupid stupid');
    expect(out.action).toBe('rejected');
    expect(db.getVideoById('v1')).toMatchObject({ status: 'rejected', transcript: 'stupid stupid stupid' });
  });
  test('no transcript (no captions) changes nothing', () => {
    seedFamily(); stupidRule();
    seedVideo(db, { video_id: 'v1' });
    expect(transcriptRules.storeTranscript(db, 'v1', null).action).toBe('none');
    expect(db.getVideoById('v1').status).toBe('approved');
  });
});

describe('background transcript fetcher', () => {
  test('fetches at most `concurrency` at once, skips ones with a transcript, stores results', async () => {
    seedFamily(); stupidRule();
    for (const id of ['a', 'b', 'c', 'd', 'e']) seedVideo(db, { video_id: id });
    setTranscript('e', 'already here');
    let active = 0, peak = 0;
    const fetchVideoData = jest.fn(async (id) => {
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 10));
      active--;
      return { video_id: id, transcript: id === 'b' ? 'stupid stupid stupid' : null };
    });
    const fetcher = transcriptRules.createFetcher({ db, fetchVideoData, concurrency: 2 });
    const queued = fetcher.enqueue(['a', 'b', 'c', 'd', 'e', 'a']);
    expect(queued).toBe(4);
    await fetcher.idle();
    expect(peak).toBeLessThanOrEqual(2);
    expect(fetchVideoData).toHaveBeenCalledTimes(4);
    expect(db.getVideoById('b').status).toBe('rejected');
    expect(db.getVideoById('a').status).toBe('approved');
    // tried recently → not fetched again
    expect(fetcher.enqueue(['a'])).toBe(0);
  });

  test('a fetch failure is logged and does not stop the queue', async () => {
    seedFamily();
    seedVideo(db, { video_id: 'a' }); seedVideo(db, { video_id: 'b' });
    const fetchVideoData = jest.fn(async (id) => { if (id === 'a') throw new Error('boom'); return { transcript: 'hi' }; });
    const fetcher = transcriptRules.createFetcher({ db, fetchVideoData, concurrency: 1 });
    fetcher.enqueue(['a', 'b']);
    await fetcher.idle();
    expect(db.getVideoById('b').transcript).toBe('hi');
  });
});

describe('parseSrt', () => {
  const { parseSrt } = require('../src/ytdlp');
  test('drops rolling auto-caption repeats', () => {
    const srt = [
      '1', '00:00:00,080 --> 00:00:01,829', '', 'Hello everyone and welcome to survive', '',
      '2', '00:00:01,829 --> 00:00:01,839', 'Hello everyone and welcome to survive', ' ', '',
      '3', '00:00:01,839 --> 00:00:04,309', 'Hello everyone and welcome to survive', 'lava for brain rots. Stupid', '',
      '4', '00:00:04,309 --> 00:00:04,319', 'lava for brain rots. Stupid', ' ', '',
    ].join('\n');
    expect(parseSrt(srt)).toBe('Hello everyone and welcome to survive lava for brain rots. Stupid');
  });
});
