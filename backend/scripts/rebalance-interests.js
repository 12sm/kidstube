#!/usr/bin/env node
// backend/scripts/rebalance-interests.js
//
// Rebuilds a profile's behaviour interest weights from watch history.
//
// Needed because applyCompletionToInterests used to fire on every 15s progress
// heartbeat, so a video left open past 80% added a full delta to each of its
// tags every tick. Profiles that sat on a few long videos ended up with a
// handful of tags thousands of points above everything else, and the feed
// collapsed onto that one topic.
//
// The rebuild replays history the way the system was meant to score it: one
// delta per completed video, on the day it was watched, with the same 0.85
// daily decay applied to tags that saw no activity that day.
//
// Usage:
//   node scripts/rebalance-interests.js --profile 6 [--dry-run]
//   node scripts/rebalance-interests.js --all [--dry-run]
//
// The previous weights are copied to profile_interests_backup before any
// write, so a bad rebuild can be restored.

const db = require('../src/db');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const all = args.includes('--all');
const profileArg = args[args.indexOf('--profile') + 1];

if (!all && (args.indexOf('--profile') === -1 || !profileArg)) {
  console.error('Usage: rebalance-interests.js (--profile <id> | --all) [--dry-run]');
  process.exit(1);
}

db.migrate();
const conn = db.getDb();

const DECAY = 0.85;         // matches applyDecayToProfile
const COMPLETION = 0.8;     // matches applyCompletionToInterests

function dayList(from, to) {
  const days = [];
  const d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d <= end) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

function rebuild(profileId) {
  const profile = conn.prepare('SELECT id, name FROM profiles WHERE id = ?').get(profileId);
  if (!profile) { console.error(`No profile ${profileId}`); return; }

  // Completed videos with their tags, oldest first.
  const rows = conn.prepare(`
    SELECT wh.video_id, wh.duration_seconds, DATE(wh.watched_at) AS day, vt.tag
    FROM watch_history wh
    JOIN video_tags vt ON vt.video_id = wh.video_id
    WHERE wh.profile_id = ?
      AND wh.duration_seconds > 0
      AND CAST(wh.progress_seconds AS REAL) / wh.duration_seconds >= ?
    ORDER BY wh.watched_at ASC
  `).all(profileId, COMPLETION);

  if (rows.length === 0) {
    console.log(`${profile.name}: no completed videos in history — leaving weights alone.`);
    return;
  }

  // day -> tag -> delta
  const byDay = new Map();
  for (const r of rows) {
    const delta = db.completionDelta(r.duration_seconds);
    if (!byDay.has(r.day)) byDay.set(r.day, new Map());
    const tags = byDay.get(r.day);
    tags.set(r.tag, (tags.get(r.tag) || 0) + delta);
  }

  // Replay day by day: add the day's deltas, decay every tag untouched that day.
  const weights = new Map();
  const today = new Date().toISOString().slice(0, 10);
  for (const day of dayList(rows[0].day, today)) {
    const todaysTags = byDay.get(day);
    if (!todaysTags) continue;   // no session that day — decay is skipped, as in insights.js
    for (const [tag, w] of weights) {
      if (!todaysTags.has(tag)) weights.set(tag, w * DECAY);
    }
    for (const [tag, delta] of todaysTags) {
      weights.set(tag, (weights.get(tag) || 0) + delta);
    }
  }

  const rebuilt = [...weights.entries()]
    .filter(([, w]) => w >= 0.01)
    .sort((a, b) => b[1] - a[1]);

  const before = conn.prepare(
    "SELECT tag, weight FROM profile_interests WHERE profile_id = ? AND source = 'behavior' ORDER BY weight DESC"
  ).all(profileId);
  const beforeMap = new Map(before.map(r => [r.tag, r.weight]));

  console.log(`\n=== ${profile.name} (profile ${profileId}) ===`);
  console.log(`${rows.length} tag-completions across ${byDay.size} active days`);
  console.log('\ntag                       before      after');
  for (const [tag, w] of rebuilt.slice(0, 15)) {
    const b = beforeMap.get(tag) || 0;
    console.log(`  ${tag.padEnd(24)} ${b.toFixed(1).padStart(8)} ${w.toFixed(1).padStart(10)}`);
  }
  const dropped = before.filter(r => !weights.has(r.tag) && r.weight >= 1);
  if (dropped.length) {
    console.log(`\ndropped (no completed watch in history): ${dropped.map(r => r.tag).join(', ')}`);
  }

  if (dryRun) { console.log('\n--dry-run: no changes written.'); return; }

  conn.exec(`
    CREATE TABLE IF NOT EXISTS profile_interests_backup (
      backed_up_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      profile_id   INTEGER,
      tag          TEXT,
      weight       REAL,
      source       TEXT,
      last_seen    DATETIME
    )
  `);

  const write = conn.transaction(() => {
    conn.prepare(`
      INSERT INTO profile_interests_backup (profile_id, tag, weight, source, last_seen)
      SELECT profile_id, tag, weight, source, last_seen FROM profile_interests WHERE profile_id = ?
    `).run(profileId);

    conn.prepare("DELETE FROM profile_interests WHERE profile_id = ? AND source = 'behavior'").run(profileId);

    const ins = conn.prepare(`
      INSERT INTO profile_interests (profile_id, tag, weight, source, last_seen)
      VALUES (?, ?, ?, 'behavior', ?)
    `);
    for (const [tag, w] of rebuilt) {
      const lastDay = [...byDay.entries()].filter(([, t]) => t.has(tag)).map(([d]) => d).pop();
      ins.run(profileId, tag, w, `${lastDay} 12:00:00`);
    }
  });
  write();

  console.log(`\nWrote ${rebuilt.length} behaviour tags (previous ${before.length} backed up to profile_interests_backup).`);
}

const targets = all
  ? conn.prepare("SELECT id FROM profiles WHERE kind = 'kid'").all().map(r => r.id)
  : [parseInt(profileArg, 10)];

for (const id of targets) rebuild(id);
