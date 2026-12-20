#!/usr/bin/env node
'use strict';

// Retro pass for transcript word-count rules (filter_rules.rule_type =
// 'transcript_count'): apply them to every approved video that already has a
// transcript. An all-profile rule rejects the video outright (gone from every
// kid's feed, reason like 'Said "stupid" 4 times'); a one-child rule, or a video
// a parent already allowed for one child, gets per-child blocks instead.
// Idempotent: re-running changes nothing new.
//
// Dry run by default: reports what would be blocked, writes nothing.
//
//   node scripts/apply-transcript-rules.js            # dry run
//   node scripts/apply-transcript-rules.js --apply    # write
//   node scripts/apply-transcript-rules.js --db /path/to/copy.db --apply
//
// --log <file>   append one JSON line per blocked video (default
//                data/transcript-rules-<date>.log next to the DB when --apply).

const path = require('path');
const fs = require('fs');

const args = { apply: false, db: null, log: null };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--apply') args.apply = true;
  else if (a === '--db') args.db = process.argv[++i];
  else if (a === '--log') args.log = process.argv[++i];
  else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 19).join('\n')); process.exit(0); }
  else { console.error(`Unknown argument: ${a}`); process.exit(2); }
}
if (args.db) process.env.DB_PATH = path.resolve(args.db);

const db = require('../src/db');
const filter = require('../src/filter');
const reviewGate = require('../src/reviewGate');
const transcriptRules = require('../src/transcriptRules');

db.migrate();
reviewGate.ensureSchema(db);
const raw = db.getDb();

const rules = db.getFilterRules().filter(r => r.rule_type === 'transcript_count');
if (rules.length === 0) { console.log('No transcript_count rules; nothing to do.'); process.exit(0); }
console.log(`Rules: ${rules.map(r => `"${r.value}" x${r.threshold || 3} (${r.profile_id ? `profile ${r.profile_id}` : 'all profiles'})`).join(', ')}`);

const rows = raw.prepare(`
  SELECT video_id, title, channel_name, discovery_source FROM videos
  WHERE status = 'approved' AND transcript IS NOT NULL AND transcript != ''
`).all();
console.log(`Checking ${rows.length} approved video(s) with transcripts${args.apply ? '' : ' (dry run)'}`);

const logPath = args.apply
  ? (args.log || path.join(path.dirname(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'kidstube.db')), `transcript-rules-${new Date().toISOString().slice(0, 10)}.log`))
  : args.log;
const out = { rejected: 0, perChild: 0, bySource: {} };
const lines = [];

const kids = raw.prepare("SELECT id FROM profiles WHERE kind = 'kid'").all().map(r => r.id);
const run = () => {
  for (const r of rows) {
    let result;
    if (args.apply) {
      result = transcriptRules.applyToVideo(db, r.video_id);
    } else {
      // Dry run: would any kid be blocked?
      const video = db.getVideoById(r.video_id);
      const hit = filter.transcriptHit(video, rules.filter(x => x.profile_id == null))
        || kids.map(pid => reviewGate.transcriptBlock(db, video, pid)).find(Boolean);
      result = hit ? { action: 'would_block', reason: hit.reason } : { action: 'none' };
    }
    if (result.action === 'none') continue;
    if (result.action === 'per_child') out.perChild++; else out.rejected++;
    out.bySource[r.discovery_source || 'subscription'] = (out.bySource[r.discovery_source || 'subscription'] || 0) + 1;
    lines.push(JSON.stringify({ at: new Date().toISOString(), video_id: r.video_id, title: r.title, channel: r.channel_name, ...result }));
  }
};
if (args.apply) raw.transaction(run)(); else run();

if (logPath && lines.length) fs.appendFileSync(logPath, lines.join('\n') + '\n');
console.log(`${args.apply ? 'Blocked' : 'Would block'}: ${out.rejected} for everyone, ${out.perChild} for one child only`);
console.log(`By source: ${JSON.stringify(out.bySource)}`);
if (logPath && lines.length) console.log(`Log: ${logPath}`);
