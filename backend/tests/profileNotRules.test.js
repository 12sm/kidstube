const { buildSystemPrompt } = require('../src/llm');

describe('safety prompt ignores recommendation notes', () => {
  const profile = 'Emery is 5. Remove: animals, sports, trick-shots — all <20% baseline.';

  test('profile interest text is not sent to the safety check', () => {
    const p = buildSystemPrompt(profile, { age: 5, safetyNotes: 'No scary content.' });
    expect(p).not.toContain('Remove: animals');
    expect(p).not.toContain('<20% baseline');
    expect(p).toContain('5 years old');
    expect(p).toContain('No scary content.');
    expect(p).toMatch(/sports, trick-shot/);
  });
});
