'use strict';

// The history file hearth's Chrome writes (scripts/hearth-history.py) wins over the saved session.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-host-history-'));
fs.mkdirSync(path.join(dataDir, 'sessions'));
process.env.DATA_DIR = dataDir;
const hs = require('../src/history-scraper');

function write(id, body) {
  fs.writeFileSync(hs.hostHistoryPath(id), JSON.stringify(body));
}

describe('history from hearth\'s Chrome', () => {
  const now = Date.parse('2026-10-28T06:00:00Z');
  const at = '2026-10-28T05:40:00Z';

  test('no file: not set up, so the saved session is used', () => {
    expect(hs.readHostHistory(41, 100, now)).toBeNull();
  });

  test('videos: ok, capped and filtered', () => {
    write(42, { at, videoIds: ['abcdefghijk', 'bad', 'ABCDEFGHIJK'], signedOut: false, error: null });
    const r = hs.readHostHistory(42, 1, now);
    expect(r.state).toBe('ok');
    expect(r.videoIds).toEqual(['abcdefghijk']);
  });

  test('signed out: expired', () => {
    write(43, { at, videoIds: [], signedOut: true, error: null });
    expect(hs.readHostHistory(43, 100, now).state).toBe('expired');
  });

  test('a Chrome failure or a stale file says nothing about the login', () => {
    write(44, { at, videoIds: [], signedOut: false, error: 'Chrome returned no page' });
    expect(hs.readHostHistory(44, 100, now)).toMatchObject({ state: null, error: 'Chrome returned no page' });
    write(45, { at: '2026-10-26T05:40:00Z', videoIds: ['abcdefghijk'], signedOut: false, error: null });
    expect(hs.readHostHistory(45, 100, now).state).toBeNull();
  });

  test('sessionInfo follows the host file when there is one', () => {
    write(46, { at, videoIds: [], signedOut: false, error: null });
    expect(hs.sessionInfo(46).exists).toBe(true);
    expect(hs.sessionInfo(47).exists).toBe(false);
  });
});
