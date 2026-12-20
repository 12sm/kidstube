'use strict';

/**
 * Taper: ease a child off a set of channels over a few weeks instead of
 * cutting them off.
 *
 * A plan (per child) says what share of the Home feed the taper channels get:
 * `start_share` on `started_on`, sliding in a straight line to `end_share`
 * after `days`, then staying there. The share is held both ways: if the
 * normal feed shows fewer taper videos it pulls more in, and if it shows more
 * it swaps the extras for the child's other picks.
 *
 * Built for Emery (Dec 2026): two days on regular YouTube left him wanting
 * Sprunki / Oren / Roblox channels; we keep those in his feed and let them
 * fade from half the page to about 15% over two weeks.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS taper_plans (
      profile_id  INTEGER PRIMARY KEY,
      started_on  TEXT    NOT NULL,
      days        INTEGER NOT NULL,
      start_share REAL    NOT NULL,
      end_share   REAL    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS taper_channels (
      profile_id INTEGER NOT NULL,
      channel_id TEXT    NOT NULL,
      PRIMARY KEY (profile_id, channel_id)
    );
  `);
}

/** Share of the page on `now` for a plan row (0..1). */
function shareFor(plan, now = Date.now()) {
  const start = Date.parse(plan.started_on + 'T00:00:00');
  const elapsed = Math.max(0, (now - start) / DAY_MS);
  const t = plan.days > 0 ? Math.min(1, elapsed / plan.days) : 1;
  return plan.start_share + (plan.end_share - plan.start_share) * t;
}

/** { share, channels:Set } for this child today, or null when there is no plan. */
function currentPlan(dbModule, profileId, now = Date.now()) {
  const db = dbModule.getDb();
  const plan = db.prepare('SELECT * FROM taper_plans WHERE profile_id = ?').get(Number(profileId));
  if (!plan) return null;
  const channels = new Set(
    db.prepare('SELECT channel_id FROM taper_channels WHERE profile_id = ?').all(Number(profileId)).map(r => r.channel_id)
  );
  if (!channels.size) return null;
  return { share: shareFor(plan, now), channels, plan };
}

/**
 * Approved videos from the taper channels this child can play, ones he hasn't
 * finished first, round-robin across channels so one channel can't fill it.
 */
function candidates(dbModule, profileId, channels, limit, seenIds = []) {
  const ids = [...channels];
  if (!ids.length) return [];
  const seen = seenIds.length ? `AND v.video_id NOT IN (${seenIds.map(() => '?').join(',')})` : '';
  return dbModule.getDb().prepare(`
    SELECT * FROM (
      SELECT v.*,
        CASE WHEN wh.duration_seconds > 0 AND wh.progress_seconds >= 0.8 * wh.duration_seconds THEN 1 ELSE 0 END AS done,
        ROW_NUMBER() OVER (
          PARTITION BY v.channel_id
          ORDER BY CASE WHEN wh.duration_seconds > 0 AND wh.progress_seconds >= 0.8 * wh.duration_seconds THEN 1 ELSE 0 END,
                   v.published_at DESC
        ) AS ch_rank
      FROM videos v
      LEFT JOIN watch_history wh ON wh.video_id = v.video_id AND wh.profile_id = ?
      WHERE v.status = 'approved'
        AND v.channel_id IN (${ids.map(() => '?').join(',')})
        ${seen}
    )
    ORDER BY done, ch_rank, published_at DESC
    LIMIT ?
  `).all(Number(profileId), ...ids, ...seenIds, limit);
}

/**
 * Hold the taper share on a composed page. `page` is the composed feed,
 * `extra` taper videos to draw on, `backfill` other videos to draw on when
 * taper videos must be swapped out. Taper videos are spread evenly.
 */
function applyToPage(page, { channels, share, limit, extra = [], backfill = [] }) {
  const isTaper = v => channels.has(v.channel_id);
  const used = new Set(page.map(v => v.video_id));
  const taper = page.filter(isTaper);
  const other = page.filter(v => !isTaper(v));

  for (const v of extra) {
    if (used.has(v.video_id) || !isTaper(v)) continue;
    taper.push(v); used.add(v.video_id);
  }
  for (const v of backfill) {
    if (used.has(v.video_id) || isTaper(v)) continue;
    other.push(v); used.add(v.video_id);
  }

  let wantTaper = Math.round(share * limit);
  wantTaper = Math.min(wantTaper, taper.length);
  // Never leave the page short: if there aren't enough others, use more taper.
  const wantOther = Math.min(limit - wantTaper, other.length);
  wantTaper = Math.min(taper.length, limit - wantOther);

  const total = wantTaper + wantOther;
  const out = [];
  let ti = 0, oi = 0;
  for (let i = 0; i < total; i++) {
    const taperSlot = Math.floor(((i + 1) * wantTaper) / total) > Math.floor((i * wantTaper) / total);
    if ((taperSlot && ti < wantTaper) || oi >= wantOther) out.push(taper[ti++]);
    else out.push(other[oi++]);
  }
  return out;
}

module.exports = { migrate, shareFor, currentPlan, candidates, applyToPage };
