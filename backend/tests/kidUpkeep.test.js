const { setupTestDb, seedProfile, seedVideo, teardownTestDb } = require('./helpers/testDb');
const gate = require('../src/reviewGate');
const up = require('../src/kidUpkeep');

let db;
beforeAll(() => { db = setupTestDb(); });
afterAll(() => teardownTestDb(db));

const status = id => db.getDb().prepare('SELECT status, rejection_reason, alive_checked_at FROM videos WHERE video_id = ?').get(id);

test('sweepRemoved rejects 404 and 401-with-no-stream, keeps 200 and 401-with-stream, leaves unknowns unchecked', async () => {
  for (const id of ['ok1', 'gone1', 'priv1', 'flaky1', 'noembed1']) seedVideo(db, { video_id: id, channel_id: 'A' });
  const codes = { ok1: 200, gone1: 404, priv1: 401, flaky1: 500, noembed1: 401 };
  const fetchImpl = async url => ({ status: codes[url.match(/v=([\w-]+)/)[1]] });
  // embedding off but our stream has it -> still plays; priv1 has no stream -> dead
  const streamImpl = async id => id === 'noembed1';
  const r = await up.sweepRemoved(db, { fetchImpl, streamImpl, retryMs: 0, now: 123 });
  expect(r).toEqual({ checked: 5, removed: 2, unknown: 1 });
  expect(status('noembed1')).toMatchObject({ status: 'approved', alive_checked_at: 123 });
  expect(status('ok1')).toMatchObject({ status: 'approved', alive_checked_at: 123 });
  expect(status('gone1')).toMatchObject({ status: 'rejected', rejection_reason: up.REMOVED_REASON });
  expect(status('priv1').status).toBe('rejected');
  expect(status('flaky1')).toMatchObject({ status: 'approved', alive_checked_at: null });
});

test('prereviewKidChannels checks only this kid\'s whitelisted channel videos without a verdict', async () => {
  seedProfile(db, { id: 6, name: 'Emery' });
  const d = db.getDb();
  d.prepare("INSERT INTO channels (channel_id, profile_id, channel_name, whitelisted) VALUES ('K', 6, 'K', 1), ('OFF', 6, 'Off', 0)").run();
  seedVideo(db, { video_id: 'k1', channel_id: 'K', title: 'nice' });
  seedVideo(db, { video_id: 'k2', channel_id: 'K', title: 'bad' });
  seedVideo(db, { video_id: 'off1', channel_id: 'OFF' });
  const seen = [];
  const review = async v => { seen.push(v.video_id); return { approved: v.title !== 'bad', reason: 'nope', tags: [] }; };

  const r = await up.prereviewKidChannels(db, gate, 6, { review });
  expect(seen.sort()).toEqual(['k1', 'k2']);
  expect(r).toEqual({ approved: 1, rejected: 1, error: 0 });
  expect(gate.getVerdict(db, 'k2', 6).verdict).toBe('rejected');

  // Second run: nothing left to check.
  seen.length = 0;
  await up.prereviewKidChannels(db, gate, 6, { review });
  expect(seen).toEqual([]);
  // And the rejected one is hidden from lists for him.
  expect(gate.hideRejectedFor(db, 6, [{ video_id: 'k1' }, { video_id: 'k2' }]).map(v => v.video_id)).toEqual(['k1']);
});
