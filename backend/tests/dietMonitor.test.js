const { getEnrichmentRatio } = require('../src/dietMonitor');
const C = require('../src/feedConstants');

// Build a stub db where `watched` is the recent-id list and `gamingSet` are gaming ids.
function stub(watched, gamingSet) {
  return {
    getRecentWatchedVideoIds: () => watched,
    getGamingVideoIds: (ids) => ids.filter(id => gamingSet.has(id)),
  };
}

test('baseline ratio when gaming stays below the monotony threshold', () => {
  const watched = Array.from({ length: 10 }, (_, i) => 'v' + i);
  // gaming fraction comfortably below MONOTONY_THRESHOLD, whatever it is tuned to
  const belowCount = Math.max(1, Math.floor((C.MONOTONY_THRESHOLD - 0.05) * 10));
  const gaming = new Set(watched.slice(0, belowCount));
  const r = getEnrichmentRatio(6, stub(watched, gaming));
  expect(r.gamingFraction).toBeLessThan(C.MONOTONY_THRESHOLD);
  expect(r.ratio).toBeCloseTo(C.ENRICHMENT_BASELINE);
});

test('escalates toward ENRICHMENT_MAX as gaming approaches 100%', () => {
  const watched = Array.from({ length: 10 }, (_, i) => 'v' + i);
  const allGaming = new Set(watched);
  const r = getEnrichmentRatio(6, stub(watched, allGaming));
  expect(r.gamingFraction).toBeCloseTo(1.0);
  expect(r.ratio).toBeCloseTo(C.ENRICHMENT_MAX);
});

test('ratio interpolates linearly up the ramp above the threshold', () => {
  const watched = Array.from({ length: 10 }, (_, i) => 'v' + i);
  const gaming = new Set(watched.slice(0, 8)); // gamingFraction 0.80, above threshold
  const r = getEnrichmentRatio(6, stub(watched, gaming));
  const t = (0.8 - C.MONOTONY_THRESHOLD) / (1 - C.MONOTONY_THRESHOLD);
  const expected = C.ENRICHMENT_BASELINE + t * (C.ENRICHMENT_MAX - C.ENRICHMENT_BASELINE);
  expect(r.ratio).toBeCloseTo(expected);
});

test('insufficient tagged signal returns baseline', () => {
  const watched = ['a', 'b', 'c']; // 3 tagged < DIET_MIN_TAGGED (5)
  const r = getEnrichmentRatio(6, stub(watched, new Set(watched)));
  expect(r.ratio).toBeCloseTo(C.ENRICHMENT_BASELINE);
  expect(r.taggedCount).toBe(3);
});
