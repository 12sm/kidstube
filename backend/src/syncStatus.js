'use strict';

/**
 * Per-kid sync health, so a broken login never fails silently again.
 *
 * Two things feed each kid's channels, and both can quietly stop working:
 *   google  — the Google OAuth token used for the weekly subscription sync
 *             (ok | expired | forbidden | not_connected)
 *   history — the saved YouTube browser login used to read watch history nightly
 *             (ok | expired | no_session)
 *
 * The nightly job records what it saw here (cron.syncSubscriptions and
 * cron.discoverFromHistory). GET /api/sync-status turns it into one plain alert
 * sentence per kid for the parent area and Front Row's Today screen.
 *
 * An error we don't recognise (network, quota, a YouTube outage) only updates
 * the error text and check time, never the state: it says nothing about the login.
 */

const db = require('./db');

const GOOGLE_STATES = ['ok', 'expired', 'forbidden', 'not_connected'];
const HISTORY_STATES = ['ok', 'expired', 'no_session'];

const nowIso = () => new Date().toISOString();
const errText = e => (e == null ? null : String(e.message || e).slice(0, 300));

// Table: sync_status, created in db.migrate().

function get(profileId) {
  return db.getDb().prepare('SELECT * FROM sync_status WHERE profile_id = ?').get(profileId) || null;
}

function ensureRow(profileId) {
  db.getDb().prepare('INSERT OR IGNORE INTO sync_status (profile_id) VALUES (?)').run(profileId);
}

function setState(kind, states, profileId, state, error = null, at = nowIso()) {
  if (!states.includes(state)) throw new Error(`Unknown ${kind} sync state: ${state}`);
  ensureRow(profileId);
  db.getDb().prepare(`
    UPDATE sync_status SET
      ${kind}_state = ?, ${kind}_error = ?, ${kind}_checked_at = ?,
      ${kind}_ok_at = CASE WHEN ? = 'ok' THEN ? ELSE ${kind}_ok_at END
    WHERE profile_id = ?
  `).run(state, state === 'ok' ? null : errText(error), at, state, at, profileId);
}

function noteError(kind, profileId, error, at = nowIso()) {
  ensureRow(profileId);
  db.getDb().prepare(
    `UPDATE sync_status SET ${kind}_error = ?, ${kind}_checked_at = ? WHERE profile_id = ?`
  ).run(errText(error), at, profileId);
}

// Recording status must never break the nightly job.
function safely(fn) {
  return (...args) => {
    try { return fn(...args); } catch (err) { console.error('[SyncStatus]', err.message); }
  };
}

const setGoogle = safely((profileId, state, error, at) => setState('google', GOOGLE_STATES, profileId, state, error, at));
const setHistory = safely((profileId, state, error, at) => setState('history', HISTORY_STATES, profileId, state, error, at));
const noteHistoryError = safely((profileId, error, at) => noteError('history', profileId, error, at));

/**
 * Map a Google API / OAuth error to a sync state, or null when it says nothing
 * about the login (network trouble, quota, 5xx).
 */
function classifyGoogleError(err) {
  if (!err) return null;
  const msg = String(err.message || err);
  const data = err.response?.data || {};
  const status = Number(err.response?.status ?? err.status ?? err.code) || null;
  const reasons = (err.errors || data.error?.errors || []).map(e => String(e?.reason || ''));

  if (data.error === 'invalid_grant' || /invalid_grant|expired or revoked/i.test(msg)) return 'expired';
  if (/no connected google account/i.test(msg)) return 'not_connected';
  if (/quota|rate ?limit/i.test(msg) || reasons.some(r => /quota|rateLimit/i.test(r))) return null;
  // Supervised (Family Link) kids' accounts can't use the YouTube Data API at all.
  if (/access forbidden/i.test(msg) || (status === 403 && reasons.includes('forbidden'))) return 'forbidden';
  return null;
}

/** Record a failed Google call; returns the state it was classified as (or null). */
const noteGoogleError = safely((profileId, err, at) => {
  const state = classifyGoogleError(err);
  if (state) setState('google', GOOGLE_STATES, profileId, state, err, at);
  else noteError('google', profileId, err, at);
  return state;
});

function defaultSessionInfo(profileId) {
  // Lazy: some test files mock history-scraper without sessionInfo.
  const hs = require('./history-scraper');
  return typeof hs.sessionInfo === 'function' ? hs.sessionInfo(profileId) : { exists: false, mtimeMs: null };
}

/**
 * The status one kid shows right now. Live facts win over what the last
 * nightly saw: no Google token means not_connected, no session file means
 * no_session, and a session file saved after the last check (a fresh login)
 * is unknown (null) until tonight's run looks at it.
 */
function profileStatus(profile, { sessionInfo = defaultSessionInfo } = {}) {
  const row = get(profile.id) || {};
  const connected = !!profile.google_refresh_token;
  const session = sessionInfo(profile.id) || { exists: false };

  let googleState = connected ? (row.google_state || null) : 'not_connected';
  if (connected && googleState === 'not_connected') googleState = null; // reconnected since

  let historyState = row.history_state || null;
  if (!session.exists) historyState = 'no_session';
  else if (historyState === 'no_session') historyState = null;
  else if (row.history_checked_at && session.mtimeMs && session.mtimeMs > Date.parse(row.history_checked_at)) {
    historyState = null; // logged in again since the last check
  }

  const google = {
    state: googleState,
    error: googleState && googleState !== 'ok' && googleState !== 'not_connected' ? row.google_error || null : null,
    checked_at: row.google_checked_at || null,
    ok_at: row.google_ok_at || null,
  };
  const history = {
    state: historyState,
    error: historyState === 'expired' ? row.history_error || null : null,
    checked_at: row.history_checked_at || null,
    ok_at: row.history_ok_at || null,
  };
  return { id: profile.id, name: profile.name, google, history, alert: alertFor(profile.name, google, history) };
}

/**
 * One plain sentence when something that used to work stopped, else null.
 * Never set up (no token, no session) is not an alert; nor is a supervised
 * account's 403 while the history login covers that kid.
 */
function alertFor(name, google, history) {
  const historyBroken = history.state === 'expired' || (history.state === 'no_session' && !!history.ok_at);
  const googleBroken = google.state === 'expired';

  if (historyBroken && googleBroken) {
    return `${name}'s YouTube login and Google connection expired. Log in again and reconnect Google in the parent area.`;
  }
  if (historyBroken) return `${name}'s YouTube login expired. Log in again to keep their history in sync.`;
  if (googleBroken) return `${name}'s Google connection expired. Reconnect it in the parent area.`;
  if (google.state === 'forbidden' && history.state === 'no_session') {
    return `${name}'s YouTube isn't syncing: their Google account can't share subscriptions and there's no saved YouTube login.`;
  }
  return null;
}

/** Every kid's status (kids only; no tokens or cookies). */
function report(opts) {
  return db.getProfiles().map(p => profileStatus(p, opts));
}

module.exports = {
  GOOGLE_STATES, HISTORY_STATES,
  get, setGoogle, setHistory, noteGoogleError, noteHistoryError,
  classifyGoogleError, profileStatus, alertFor, report,
};
