const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const taper = require('../src/taper');

const DAY = 24 * 60 * 60 * 1000;
const plan = { started_on: '2026-12-03', days: 14, start_share: 0.5, end_share: 0.15 };
const day0 = Date.parse('2026-12-03T12:00:00');

describe('shareFor', () => {
  test('starts at start_share, ends at end_share, then holds', () => {
    expect(taper.shareFor(plan, Date.parse('2026-12-03T00:00:00'))).toBeCloseTo(0.5);
    expect(taper.shareFor(plan, Date.parse('2026-12-10T00:00:00'))).toBeCloseTo(0.325);
    expect(taper.shareFor(plan, Date.parse('2026-12-17T00:00:00'))).toBeCloseTo(0.15);
    expect(taper.shareFor(plan, Date.parse('2027-02-01T00:00:00'))).toBeCloseTo(0.15);
  });
  test('before the start date it holds start_share', () => {
    expect(taper.shareFor(plan, Date.parse('2026-11-01T00:00:00'))).toBeCloseTo(0.5);
  });
});

const v = (id, ch) => ({ video_id: id, channel_id: ch });

describe('applyToPage', () => {
  const channels = new Set(['T']);
  const others = Array.from({ length: 20 }, (_, i) => v(`o${i}`, `C${i}`));
  const tapers = Array.from({ length: 20 }, (_, i) => v(`t${i}`, 'T'));

  test('pulls taper videos up to the share, spread through the page', () => {
    const out = taper.applyToPage(others, { channels, share: 0.5, limit: 20, extra: tapers });
    expect(out).toHaveLength(20);
    expect(out.filter(x => x.channel_id === 'T')).toHaveLength(10);
    // spread: no two taper videos in the first 4 slots back to back
    const flags = out.map(x => x.channel_id === 'T');
    expect(flags.slice(0, 4).filter(Boolean)).toHaveLength(2);
    expect(flags[0] && flags[1]).toBe(false);
  });

  test('swaps out extra taper videos for others at a low share', () => {
    const mixed = [...tapers.slice(0, 15), ...others.slice(0, 5)];
    const out = taper.applyToPage(mixed, { channels, share: 0.15, limit: 20, extra: [], backfill: others.slice(5) });
    expect(out).toHaveLength(20);
    expect(out.filter(x => x.channel_id === 'T')).toHaveLength(3);
  });

  test('never leaves the page short', () => {
    const out = taper.applyToPage(others.slice(0, 5), { channels, share: 0.15, limit: 20, extra: tapers });
    expect(out).toHaveLength(20);
  });

  test('no duplicates', () => {
    const out = taper.applyToPage([...others.slice(0, 10), tapers[0]], { channels, share: 0.5, limit: 20, extra: tapers });
    expect(new Set(out.map(x => x.video_id)).size).toBe(out.length);
  });
});

describe('currentPlan + candidates', () => {
  let db;
  beforeAll(() => { db = setupTestDb(); });
  afterAll(() => teardownTestDb(db));

  test('no plan → null', () => {
    expect(taper.currentPlan(db, 6, day0)).toBeNull();
  });

  test('plan and channels, round-robin unwatched first', () => {
    seedProfile(db, { id: 6, name: 'Emery' });
    const d = db.getDb();
    d.prepare("INSERT INTO taper_plans VALUES (6, '2026-12-03', 14, 0.5, 0.15)").run();
    d.prepare("INSERT INTO taper_channels VALUES (6, 'A'), (6, 'B')").run();
    for (let i = 0; i < 3; i++) seedVideo(db, { video_id: `a${i}`, channel_id: 'A' });
    seedVideo(db, { video_id: 'b0', channel_id: 'B' });
    seedVideo(db, { video_id: 'x0', channel_id: 'X' });
    seedVideo(db, { video_id: 'a_rej', channel_id: 'A', status: 'rejected' });
    d.prepare("INSERT INTO watch_history (profile_id, video_id, progress_seconds, duration_seconds) VALUES (6, 'b0', 300, 300)").run();

    const p = taper.currentPlan(db, 6, day0 + 7 * DAY);
    expect(p.share).toBeCloseTo(0.5 - 0.35 * (7.5 / 14));
    expect([...p.channels].sort()).toEqual(['A', 'B']);

    const c = taper.candidates(db, 6, p.channels, 10, ['a2']);
    const ids = c.map(r => r.video_id);
    expect(ids).not.toContain('x0');
    expect(ids).not.toContain('a_rej');
    expect(ids).not.toContain('a2');
    expect(ids[ids.length - 1]).toBe('b0'); // finished goes last
  });
});
