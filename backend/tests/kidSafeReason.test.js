// backend/tests/kidSafeReason.test.js
// The reason on the kid's blocked screen must be kid-safe.
const { kidSafeReason } = require('../src/kidSafeReason');

describe('kidSafeReason', () => {
  test.each([
    ['Streamer says "fuck" repeatedly', 'Blocked for use of expletives.'],
    ['Constant swearing: shit, damn', 'Blocked for use of expletives.'],
    ['Masked swearing like f*ck and sh!t', 'Blocked for use of expletives.'],
    ['Contains a$$ jokes', 'Blocked for use of expletives.'],
    ['Sexual innuendo throughout', 'Blocked for mature themes.'],
    ['Graphic gore and decapitation', 'Blocked for violence.'],
    ['Bloody murder scene with screaming and swearing (bitch)', 'Blocked for use of expletives and violence.'],
    ['Uses the word retarded as an insult', 'Blocked for hurtful language.'],
    ['LLM: references suicide', 'Blocked for mature themes.'],
  ])('%s → %s', (raw, out) => {
    expect(kidSafeReason(raw, 'Emery')).toBe(out);
  });

  test('clean reasons pass through untouched', () => {
    expect(kidSafeReason('scary themes and jump scares', 'Emery')).toBe('scary themes and jump scares');
    expect(kidSafeReason('use of expletives', 'Emery')).toBe('use of expletives');
    expect(kidSafeReason("The safety check couldn't finish for this video, so it was kept blocked to be safe.", 'Emery'))
      .toBe("The safety check couldn't finish for this video, so it was kept blocked to be safe.");
    expect(kidSafeReason('Not approved: Manual rejection', 'Weston')).toBe('Not approved: Manual rejection');
    expect(kidSafeReason('LLM: brainrot meme content', 'Weston')).toBe('brainrot meme content');
  });

  test('no false hits on ordinary words', () => {
    for (const r of ['stable gameplay, classic music', 'skill-based assassin game recap', 'cockpit tour of a plane', 'method for 100% runs']) {
      expect(kidSafeReason(r, 'Weston')).toBe(r);
    }
  });

  test("anything it can't vouch for falls back to a generic line", () => {
    expect(kidSafeReason('Creator yells "skibidi zorp" at viewers', 'Emery')).toBe('Not a good fit for Emery right now.');
    expect(kidSafeReason("calls people 'zorbs' constantly", 'Emery')).toBe('Not a good fit for Emery right now.');
    expect(kidSafeReason('weird text \u0000 here', 'Weston')).toBe('Not a good fit for Weston right now.');
    expect(kidSafeReason(null, 'Weston')).toBe('Not a good fit for Weston right now.');
    expect(kidSafeReason('', undefined)).toBe('Not a good fit right now.');
  });

  test('long reasons are trimmed', () => {
    const out = kidSafeReason('scary themes '.repeat(30), 'Emery');
    expect(out.length).toBeLessThanOrEqual(121);
    expect(out.endsWith('…')).toBe(true);
  });
});

test('review prompt asks for kid-safe neutral reasons (no prompt version bump)', () => {
  const llm = require('../src/llm');
  const reviewGate = require('../src/reviewGate');
  for (const strict of [true, false]) {
    const p = llm.buildSystemPrompt(null, { strict });
    expect(p).toMatch(/A child may read it/);
    expect(p).toMatch(/"use of expletives"/);
    expect(p).toMatch(/Never quote or spell out swear words/);
  }
  expect(reviewGate.PROMPT_VERSION).toBe('gate-v2');
});
