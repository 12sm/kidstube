'use strict';

/**
 * Nightly upkeep so a kid never taps a video and gets "Oops! That video isn't
 * ready yet":
 *
 * - sweepRemoved: videos deleted, made private or with embedding turned off on
 *   YouTube can't play here. Check approved videos against YouTube's oEmbed
 *   (200 = fine; 401/403/404 = can't play) and reject the dead ones. Oldest
 *   check first, a capped number per night, so the whole library rotates.
 * - prereviewKidChannels: every video is checked per child before it plays.
 *   Videos never checked for this child get checked at tap time, and a
 *   rejection or a timeout there is what shows the "Oops". Check them ahead,
 *   newest first and round-robin across channels, so the feed and channel
 *   pages can hide the ones that fail.
 *
 * Added Dec 2026 after Emery kept hitting "Oops": 4,252 of the 6,483 videos in
 * his channels had never been checked for him, and about 1 in 6 were gone
 * from YouTube.
 */

const REMOVED_REASON = 'Removed from YouTube or no way to play it';

function migrate(db) {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('videos') WHERE name='alive_checked_at'").get();
  if (!has) db.exec('ALTER TABLE videos ADD COLUMN alive_checked_at INTEGER');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const INVIDIOUS_URL = process.env.INVIDIOUS_URL || 'http://invidious:3000';

/** Does our own stream path (Invidious, 360p mp4 then DASH itags) have this video? true/false, null = couldn't tell. */
async function streamExists(videoId, { fetchImpl = fetch } = {}) {
  let sawError = false;
  for (const itag of [18, 136, 137]) {
    try {
      const r = await fetchImpl(`${INVIDIOUS_URL}/latest_version?id=${videoId}&itag=${itag}`, { redirect: 'manual' });
      if (r.headers.get('location')) return true;
    } catch { sawError = true; }
  }
  return sawError ? null : false;
}

/**
 * true = plays, false = gone, null = couldn't tell (leave it).
 * oEmbed 401 means the owner turned embedding off: the web player then plays our
 * own stream instead, so that only counts as dead when no stream exists either.
 * 403/404 = deleted or private: dead.
 */
async function isAlive(videoId, { fetchImpl = fetch, retryMs = 5000, streamImpl = streamExists } = {}) {
  for (let t = 0; t < 3; t++) {
    try {
      const r = await fetchImpl(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${videoId}`);
      if (r.status === 200) return true;
      if (r.status === 401) { const st = await streamImpl(videoId); if (st !== null) return st; }
      else if (r.status === 403 || r.status === 404) return false;
    } catch { /* network: retry */ }
    if (retryMs) await sleep(retryMs * (t + 1));
  }
  return null;
}

async function sweepRemoved(dbModule, { limit = 2000, concurrency = 6, fetchImpl, retryMs, streamImpl, now = Date.now() } = {}) {
  const d = dbModule.getDb();
  const rows = d.prepare(`
    SELECT video_id FROM videos WHERE status = 'approved'
    ORDER BY alive_checked_at IS NOT NULL, alive_checked_at, published_at DESC
    LIMIT ?
  `).all(limit);
  const mark = d.prepare('UPDATE videos SET alive_checked_at = ? WHERE video_id = ?');
  const out = { checked: 0, removed: 0, unknown: 0 };
  await pool(rows, concurrency, async ({ video_id }) => {
    const a = await isAlive(video_id, { fetchImpl, retryMs, streamImpl });
    if (a === false) { dbModule.updateVideoStatus(video_id, 'rejected', REMOVED_REASON); out.removed++; }
    if (a === null) out.unknown++;
    else mark.run(now, video_id);
    out.checked++;
  });
  return out;
}

/** Approved videos in this kid's whitelisted channels with no current verdict, round-robin newest first. */
function unreviewedForKid(dbModule, gate, profileId) {
  const vids = dbModule.getDb().prepare(`
    SELECT v.* FROM videos v
    JOIN channels c ON c.channel_id = v.channel_id AND c.profile_id = ? AND c.whitelisted = 1
    WHERE v.status = 'approved'
    ORDER BY v.published_at DESC
  `).all(profileId);
  const todo = vids.filter(v => {
    const c = gate.getVerdict(dbModule, v.video_id, profileId);
    return !(c && gate.isCurrent(dbModule, c, profileId));
  });
  const by = new Map();
  for (const v of todo) { if (!by.has(v.channel_id)) by.set(v.channel_id, []); by.get(v.channel_id).push(v); }
  const lists = [...by.values()];
  const order = [];
  for (let r = 0; order.length < todo.length; r++) for (const l of lists) if (l[r]) order.push(l[r]);
  return order;
}

async function prereviewKidChannels(dbModule, gate, profileId, { limit = 400, concurrency = 3, timeoutMs = 30000, review } = {}) {
  const todo = unreviewedForKid(dbModule, gate, profileId).slice(0, limit);
  const out = { approved: 0, rejected: 0, error: 0 };
  await pool(todo, concurrency, async v => {
    try {
      const r = await gate.reviewForProfile(dbModule, v, profileId, { timeoutMs, ...(review ? { review } : {}) });
      out[r.verdict === 'approved' ? 'approved' : r.verdict === 'rejected' ? 'rejected' : 'error']++;
    } catch { out.error++; }
  });
  return out;
}

module.exports = { migrate, isAlive, streamExists, sweepRemoved, unreviewedForKid, prereviewKidChannels, REMOVED_REASON };
