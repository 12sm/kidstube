// backend/src/offlineSelect.js
const db = require('./db');
const channelCooldown = require('./channelCooldown');

const DAY = 'datetime(\'now\', \'-7 days\')';

function daysAgoLabel(watchedAt) {
  const diffMs = Date.now() - new Date(watchedAt + 'Z').getTime();
  const d = Math.floor(diffMs / 86400000);
  if (d <= 0) return 'watched today';
  return `watched ${d}d ago`;
}

// Approved videos watched in the last 7 days, newest watch first.
function recentlyWatched(profileId) {
  return db.getDb().prepare(`
    SELECT v.video_id, v.channel_id, v.channel_name, v.duration_seconds, wh.watched_at
    FROM watch_history wh
    JOIN videos v ON v.video_id = wh.video_id
    WHERE wh.profile_id = ? AND v.status = 'approved'
      AND wh.watched_at >= ${DAY}
    ORDER BY wh.watched_at DESC
  `).all(profileId);
}

// Approved, unwatched videos from the profile's most-watched channels (last 7d), newest first.
function freshFromTopChannels(profileId, excludeIds) {
  const rows = db.getDb().prepare(`
    SELECT v.video_id, v.channel_id, v.channel_name, v.duration_seconds
    FROM videos v
    WHERE v.status = 'approved'
      AND v.channel_id IN (
        SELECT v2.channel_id FROM watch_history wh
        JOIN videos v2 ON v2.video_id = wh.video_id
        WHERE wh.profile_id = ? AND wh.watched_at >= ${DAY}
        GROUP BY v2.channel_id ORDER BY COUNT(*) DESC LIMIT 10
      )
      AND v.video_id NOT IN (SELECT video_id FROM watch_history WHERE profile_id = ?)
    ORDER BY v.published_at DESC
  `).all(profileId, profileId);
  return rows.filter(r => !excludeIds.has(r.video_id));
}

// Approved videos matching topic tags (or title/channel fallback), preferably unwatched, newest first.
function topicMatches(profileId, topicTags, excludeIds) {
  if (!topicTags.length) return [];
  const lowered = topicTags.map(t => t.toLowerCase());
  const tagPh = lowered.map(() => '?').join(',');
  const likeClauses = lowered.map(() => '(LOWER(v.title) LIKE ? OR LOWER(v.channel_name) LIKE ?)').join(' OR ');
  const likeArgs = lowered.flatMap(t => [`%${t}%`, `%${t}%`]);
  const rows = db.getDb().prepare(`
    SELECT DISTINCT v.video_id, v.channel_id, v.channel_name, v.duration_seconds, v.title,
           (SELECT LOWER(tag) FROM video_tags WHERE video_id = v.video_id AND LOWER(tag) IN (${tagPh}) LIMIT 1) AS matched_tag,
           EXISTS(SELECT 1 FROM watch_history wh WHERE wh.profile_id = ? AND wh.video_id = v.video_id) AS is_watched
    FROM videos v
    LEFT JOIN video_tags vt ON vt.video_id = v.video_id
    WHERE v.status = 'approved'
      AND (LOWER(vt.tag) IN (${tagPh}) OR ${likeClauses})
    ORDER BY is_watched ASC, v.published_at DESC
  `).all(...lowered, profileId, ...lowered, ...likeArgs);
  return rows
    .filter(r => !excludeIds.has(r.video_id))
    .map(r => {
      const matched = r.matched_tag
        || lowered.find(t => (r.title || '').toLowerCase().includes(t) || (r.channel_name || '').toLowerCase().includes(t))
        || lowered[0];
      return { ...r, reason: `topic: ${matched}` };
    });
}

// Any approved video not already chosen, newest first — last-resort fallback.
function anyApproved(excludeIds) {
  const rows = db.getDb().prepare(`
    SELECT v.video_id, v.channel_id, v.channel_name, v.duration_seconds
    FROM videos v
    WHERE v.status = 'approved'
    ORDER BY v.published_at DESC
  `).all();
  return rows.filter(r => !excludeIds.has(r.video_id));
}

function selectOfflineVideos(profileId, { targetMinutes = 180, topicTags = [], perChannelCap = 4 } = {}) {
  const targetSecs = targetMinutes * 60;
  const historyBudget = targetSecs * 0.7;
  const chosen = [];
  const chosenIds = new Set();
  const channelCount = {};

  // Channels on a variety-limit cooldown right now are left out of the picks.
  const locked = channelCooldown.lockedChannels(db, profileId);
  const canAdd = (v) => {
    if (chosenIds.has(v.video_id)) return false;
    if (locked.has(v.channel_id)) return false;
    if ((channelCount[v.channel_id] || 0) >= perChannelCap) return false;
    return true;
  };
  const add = (v, reason) => {
    chosen.push({ video_id: v.video_id, reason, duration_seconds: v.duration_seconds || 0, channel_id: v.channel_id });
    chosenIds.add(v.video_id);
    channelCount[v.channel_id] = (channelCount[v.channel_id] || 0) + 1;
  };
  const sumSecs = () => chosen.reduce((s, v) => s + v.duration_seconds, 0);

  // 1. History block (70%): watched, then fresh-from-top-channels
  for (const v of recentlyWatched(profileId)) {
    if (sumSecs() >= historyBudget) break;
    if (canAdd(v)) add(v, daysAgoLabel(v.watched_at));
  }
  for (const v of freshFromTopChannels(profileId, chosenIds)) {
    if (sumSecs() >= historyBudget) break;
    if (canAdd(v)) add(v, `more from ${v.channel_name || 'this channel'}`);
  }

  // 2. Topic block (30%): fill remaining toward target
  for (const v of topicMatches(profileId, topicTags, chosenIds)) {
    if (sumSecs() >= targetSecs) break;
    if (canAdd(v)) add(v, v.reason);
  }

  // 3. Spillover: if still short, keep pulling fresh-from-top-channels then any approved
  if (sumSecs() < targetSecs) {
    for (const v of freshFromTopChannels(profileId, chosenIds)) {
      if (sumSecs() >= targetSecs) break;
      if (canAdd(v)) add(v, `more from ${v.channel_name || 'this channel'}`);
    }
  }
  if (sumSecs() < targetSecs) {
    for (const v of anyApproved(chosenIds)) {
      if (sumSecs() >= targetSecs) break;
      if (canAdd(v)) add(v, `more from ${v.channel_name || 'this channel'}`);
    }
  }

  return chosen;
}

module.exports = { selectOfflineVideos };
