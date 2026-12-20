'use strict';

// Channel variety limit: a kid can watch at most N videos from one channel in
// a rolling window of W hours. Only real watches count (2+ minutes, or most of
// a video shorter than that). When the limit is hit the channel is locked
// until the oldest of the last N counted watches ages out of the window:
//   unlock_at = (oldest counted watch among the last N) + W
// No separate cooldown setting. Grown-up profiles are exempt.
//
// Per-channel overrides: a row in channel_limit_overrides replaces the kid's
// max_videos / window_hours for that one channel (every other channel keeps the
// kid's default). The same row's feed_cap thins the channel out of discovery:
// the home feed / up next / lock-screen picks show at most `feed_cap` videos
// from the whole restricted set per load (the smallest cap among the rows
// wins); feed_cap 0 removes the channel from those lists entirely; NULL leaves
// the feed alone. The kid's on/off switch turns overrides off too.
//
// Settings: channel_limit_settings (one row per kid; missing row = defaults).
// Overrides: channel_limit_overrides (profile_id + channel_id).
// Counted watches: channel_watch_log (counted_at in epoch ms).

const HOUR_MS = 60 * 60 * 1000;
const DEFAULTS = Object.freeze({ enabled: true, max_videos: 3, window_hours: 2 });
const LIMITS = Object.freeze({ max_videos: [1, 20], window_hours: [0.5, 24], feed_cap: [0, 20] });
// A watch counts once he's 2 minutes in.
const COUNT_AFTER_SECONDS = 120;
// One play crosses the threshold once; scrubbing back and forth over it in the
// same sitting must not log the same video again.
const SAME_VIDEO_DEDUPE_MS = 10 * 60 * 1000;
// Parent "play once" pass: lets the next play-gate check of that video for that
// child through, then it's used up. Unused passes expire.
const PASS_MS = 10 * 60 * 1000;

const KID_NOTICE = "You've watched lots from this channel! Let's try something new.";

function raw(dbModule) { return dbModule.getDb(); }

// ── Settings ────────────────────────────────────────────────────────────────

/**
 * This kid's limit, or null for a grown-up profile (exempt) or unknown profile.
 * @returns {{ enabled: boolean, max_videos: number, window_hours: number } | null}
 */
function getSettings(dbModule, profileId) {
  const id = Number(profileId);
  const profile = raw(dbModule).prepare('SELECT kind FROM profiles WHERE id = ?').get(id);
  if (!profile || profile.kind === 'adult') return null;
  const row = raw(dbModule).prepare(
    'SELECT enabled, max_videos, window_hours FROM channel_limit_settings WHERE profile_id = ?'
  ).get(id);
  if (!row) return { ...DEFAULTS };
  return { enabled: row.enabled === 1, max_videos: row.max_videos, window_hours: row.window_hours };
}

function validate(input, current) {
  const out = { ...current };
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('enabled must be true or false');
    out.enabled = input.enabled;
  }
  if (input.max_videos !== undefined) {
    const n = Number(input.max_videos);
    const [lo, hi] = LIMITS.max_videos;
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`max_videos must be a whole number from ${lo} to ${hi}`);
    out.max_videos = n;
  }
  if (input.window_hours !== undefined) {
    const w = Number(input.window_hours);
    const [lo, hi] = LIMITS.window_hours;
    if (!Number.isFinite(w) || w < lo || w > hi) throw new Error(`window_hours must be from ${lo} to ${hi}`);
    out.window_hours = Math.round(w * 4) / 4; // quarter hours
  }
  return out;
}

function saveSettings(dbModule, profileId, input = {}) {
  const current = getSettings(dbModule, profileId);
  if (!current) throw new Error('Channel limits only apply to kid profiles');
  const next = validate(input, current);
  raw(dbModule).prepare(`
    INSERT INTO channel_limit_settings (profile_id, enabled, max_videos, window_hours, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(profile_id) DO UPDATE SET
      enabled = excluded.enabled, max_videos = excluded.max_videos,
      window_hours = excluded.window_hours, updated_at = CURRENT_TIMESTAMP
  `).run(Number(profileId), next.enabled ? 1 : 0, next.max_videos, next.window_hours);
  return next;
}

// ── Per-channel overrides ───────────────────────────────────────────────────

const CHANNEL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** This kid's overrides: [{ channel_id, channel_name, max_videos, window_hours, feed_cap }]. */
function listOverrides(dbModule, profileId) {
  return raw(dbModule).prepare(`
    SELECT o.channel_id, o.max_videos, o.window_hours, o.feed_cap,
      COALESCE(
        (SELECT c.channel_name FROM channels c WHERE c.channel_id = o.channel_id AND c.channel_name IS NOT NULL LIMIT 1),
        (SELECT v.channel_name FROM videos v WHERE v.channel_id = o.channel_id AND v.channel_name IS NOT NULL LIMIT 1),
        o.channel_id
      ) AS channel_name
    FROM channel_limit_overrides o WHERE o.profile_id = ?
    ORDER BY channel_name COLLATE NOCASE, o.channel_id
  `).all(Number(profileId));
}

function overrideMap(dbModule, profileId) {
  return new Map(listOverrides(dbModule, profileId).map(o => [o.channel_id, o]));
}

function validateOverride(input, current) {
  const out = { ...current };
  const [mLo, mHi] = LIMITS.max_videos;
  if (input.max_videos !== undefined) {
    const n = Number(input.max_videos);
    if (!Number.isInteger(n) || n < mLo || n > mHi) throw new Error(`max_videos must be a whole number from ${mLo} to ${mHi}`);
    out.max_videos = n;
  }
  const [wLo, wHi] = LIMITS.window_hours;
  if (input.window_hours !== undefined) {
    const w = Number(input.window_hours);
    if (!Number.isFinite(w) || w < wLo || w > wHi) throw new Error(`window_hours must be from ${wLo} to ${wHi}`);
    out.window_hours = Math.round(w * 4) / 4; // quarter hours
  }
  if (input.feed_cap !== undefined) {
    if (input.feed_cap === null || input.feed_cap === '') {
      out.feed_cap = null;
    } else {
      const n = Number(input.feed_cap);
      const [lo, hi] = LIMITS.feed_cap;
      if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`feed_cap must be blank or a whole number from ${lo} to ${hi}`);
      out.feed_cap = n;
    }
  }
  return out;
}

/**
 * Add or change one channel's override for a kid. Omitted fields keep their
 * value; a new row starts from the kid's own limit and no feed cap.
 * @returns {{ channel_id, max_videos, window_hours, feed_cap }}
 */
function saveOverride(dbModule, profileId, channelId, input = {}) {
  const s = getSettings(dbModule, profileId);
  if (!s) throw new Error('Channel limits only apply to kid profiles');
  const id = String(channelId || '').trim();
  if (!CHANNEL_ID_RE.test(id)) throw new Error('channel_id looks wrong (expected a YouTube channel id like UC...)');
  const existing = raw(dbModule).prepare(
    'SELECT max_videos, window_hours, feed_cap FROM channel_limit_overrides WHERE profile_id = ? AND channel_id = ?'
  ).get(Number(profileId), id);
  const base = existing || { max_videos: s.max_videos, window_hours: s.window_hours, feed_cap: null };
  const next = validateOverride(input, base);
  raw(dbModule).prepare(`
    INSERT INTO channel_limit_overrides (profile_id, channel_id, max_videos, window_hours, feed_cap, updated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(profile_id, channel_id) DO UPDATE SET
      max_videos = excluded.max_videos, window_hours = excluded.window_hours,
      feed_cap = excluded.feed_cap, updated_at = CURRENT_TIMESTAMP
  `).run(Number(profileId), id, next.max_videos, next.window_hours, next.feed_cap);
  return { channel_id: id, ...next };
}

/** @returns {boolean} true when a row was removed */
function deleteOverride(dbModule, profileId, channelId) {
  return raw(dbModule).prepare(
    'DELETE FROM channel_limit_overrides WHERE profile_id = ? AND channel_id = ?'
  ).run(Number(profileId), String(channelId)).changes > 0;
}

// ── Counting watches ────────────────────────────────────────────────────────

// Seconds in at which this video counts: 2 minutes, or 90% of a shorter video
// (a 90-second video watched to the end wasn't bailed on).
function countThreshold(durationSeconds) {
  const d = Number(durationSeconds) || 0;
  if (d > 0 && d < COUNT_AFTER_SECONDS) return Math.max(1, Math.floor(d * 0.9));
  return COUNT_AFTER_SECONDS;
}

/**
 * Called on every progress save. Logs one counted watch when this save carries
 * the play past the threshold (previous saved progress below it, this one at or
 * above it). Re-watching from the start crosses it again and counts again.
 * @returns {boolean} true when a watch was counted
 */
function recordProgress(dbModule, { profileId, videoId, prevProgress = 0, progress, duration = 0, now = Date.now() }) {
  if (!getSettings(dbModule, profileId)) return false; // grown-ups: nothing to count
  const video = raw(dbModule).prepare('SELECT channel_id, duration_seconds FROM videos WHERE video_id = ?').get(videoId);
  if (!video || !video.channel_id) return false;
  const threshold = countThreshold(duration || video.duration_seconds);
  if (!(Number(prevProgress) < threshold && Number(progress) >= threshold)) return false;

  const recent = raw(dbModule).prepare(
    'SELECT 1 FROM channel_watch_log WHERE profile_id = ? AND video_id = ? AND counted_at > ?'
  ).get(Number(profileId), videoId, now - SAME_VIDEO_DEDUPE_MS);
  if (recent) return false;

  raw(dbModule).prepare(
    'INSERT INTO channel_watch_log (profile_id, video_id, channel_id, counted_at) VALUES (?, ?, ?, ?)'
  ).run(Number(profileId), videoId, video.channel_id, now);
  return true;
}

// ── Lock state ──────────────────────────────────────────────────────────────

/**
 * Pure unlock math. `times` are this channel's counted watches (ms) within the
 * window. Locked when there are at least N of them; opens when the oldest of
 * the last N ages out.
 * @returns {number|null} unlock time in ms, or null when not locked
 */
function unlockAt(times, maxVideos, windowHours, now = Date.now()) {
  const windowMs = windowHours * HOUR_MS;
  const inWindow = times.filter(t => t > now - windowMs).sort((a, b) => a - b);
  if (inWindow.length < maxVideos) return null;
  const at = inWindow[inWindow.length - maxVideos] + windowMs;
  return at > now ? at : null;
}

/**
 * Channels locked for this kid right now. Each entry carries the limit that
 * applied (the channel's override, else the kid's default).
 * @returns {Map<string, { unlock_at: number, count: number, max_videos: number, window_hours: number }>}
 */
function lockedChannels(dbModule, profileId, now = Date.now()) {
  const s = getSettings(dbModule, profileId);
  const out = new Map();
  if (!s || !s.enabled) return out;
  const overrides = overrideMap(dbModule, profileId);
  const widest = Math.max(s.window_hours, ...[...overrides.values()].map(o => o.window_hours));
  const rows = raw(dbModule).prepare(
    'SELECT channel_id, counted_at FROM channel_watch_log WHERE profile_id = ? AND counted_at > ?'
  ).all(Number(profileId), now - widest * HOUR_MS);
  const byChannel = new Map();
  for (const r of rows) {
    if (!byChannel.has(r.channel_id)) byChannel.set(r.channel_id, []);
    byChannel.get(r.channel_id).push(r.counted_at);
  }
  for (const [channelId, times] of byChannel) {
    const lim = overrides.get(channelId) || s;
    const at = unlockAt(times, lim.max_videos, lim.window_hours, now);
    if (at) {
      const inWindow = times.filter(t => t > now - lim.window_hours * HOUR_MS).length;
      out.set(channelId, { unlock_at: at, count: inWindow, max_videos: lim.max_videos, window_hours: lim.window_hours });
    }
  }
  return out;
}

/**
 * Is this video's channel locked for this kid? Includes the settings so the
 * parent screen can explain it.
 * @returns {null | { channel_id, channel_name, unlock_at, count, max_videos, window_hours }}
 */
function videoStatus(dbModule, profileId, videoId, now = Date.now()) {
  const video = raw(dbModule).prepare('SELECT channel_id, channel_name FROM videos WHERE video_id = ?').get(videoId);
  if (!video || !video.channel_id) return null;
  const lock = lockedChannels(dbModule, profileId, now).get(video.channel_id);
  if (!lock) return null;
  return {
    channel_id: video.channel_id, channel_name: video.channel_name,
    unlock_at: lock.unlock_at, count: lock.count,
    max_videos: lock.max_videos, window_hours: lock.window_hours,
  };
}

/** Drop videos from channels locked for this kid (feed, up next, offline picks). */
function withoutLocked(dbModule, profileId, videos, now = Date.now()) {
  if (!profileId || !Array.isArray(videos) || videos.length === 0) return videos;
  const locked = lockedChannels(dbModule, profileId, now);
  return locked.size ? videos.filter(v => !locked.has(v.channel_id)) : videos;
}

// ── Feed reduction ──────────────────────────────────────────────────────────

/**
 * Which channels are thinned out of discovery for this kid, or null for none.
 * `removed` (feed_cap 0) never show; `limited` (feed_cap 1+) share `cap` slots
 * (the smallest cap among them).
 * @returns {null | { removed: Set<string>, limited: Set<string>, cap: number }}
 */
function feedRestrictions(dbModule, profileId) {
  const s = getSettings(dbModule, profileId);
  if (!s || !s.enabled) return null;
  const removed = new Set();
  const limited = new Set();
  let cap = Infinity;
  for (const o of listOverrides(dbModule, profileId)) {
    if (o.feed_cap === null || o.feed_cap === undefined) continue;
    if (o.feed_cap === 0) removed.add(o.channel_id);
    else { limited.add(o.channel_id); cap = Math.min(cap, o.feed_cap); }
  }
  if (!removed.size && !limited.size) return null;
  return { removed, limited, cap };
}

/**
 * Apply feed_cap to a list of videos in order: drop `removed` channels, keep
 * only the first `cap` videos from the restricted set. Used for the home feed
 * pool and Up Next (not search, which still lists everything).
 */
function capRestricted(dbModule, profileId, videos) {
  if (!profileId || !Array.isArray(videos) || videos.length === 0) return videos;
  const r = feedRestrictions(dbModule, profileId);
  if (!r) return videos;
  let kept = 0;
  return videos.filter(v => {
    if (r.removed.has(v.channel_id)) return false;
    if (r.limited.has(v.channel_id)) {
      if (kept >= r.cap) return false;
      kept++;
    }
    return true;
  });
}

/** Search keeps them listed, marked with when the channel opens again. */
function markLocked(dbModule, profileId, videos, now = Date.now()) {
  if (!profileId || !Array.isArray(videos) || videos.length === 0) return videos;
  const locked = lockedChannels(dbModule, profileId, now);
  if (!locked.size) return videos;
  return videos.map(v => {
    const l = locked.get(v.channel_id);
    return l ? { ...v, locked_until: new Date(l.unlock_at).toISOString() } : v;
  });
}

// ── Parent "play once" ──────────────────────────────────────────────────────

const passes = new Map(); // `${profileId}|${videoId}` → expires ms

function grantPass(profileId, videoId, now = Date.now()) {
  passes.set(`${Number(profileId)}|${videoId}`, now + PASS_MS);
}

// True (and the pass is used up) when a parent granted one for this play.
function usePass(profileId, videoId, now = Date.now()) {
  const key = `${Number(profileId)}|${videoId}`;
  const exp = passes.get(key);
  if (!exp) return false;
  passes.delete(key);
  return exp > now;
}

function clearPasses() { passes.clear(); }

module.exports = {
  DEFAULTS,
  LIMITS,
  COUNT_AFTER_SECONDS,
  KID_NOTICE,
  PASS_MS,
  getSettings,
  saveSettings,
  listOverrides,
  saveOverride,
  deleteOverride,
  feedRestrictions,
  capRestricted,
  countThreshold,
  recordProgress,
  unlockAt,
  lockedChannels,
  videoStatus,
  withoutLocked,
  markLocked,
  grantPass,
  usePass,
  clearPasses,
};
