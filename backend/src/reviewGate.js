'use strict';

// Review gate for videos that did NOT come from a parent-approved channel
// (open-YouTube search results and enrichment-topic searches).
//
// Such a video is playable for a child only after the LLM has approved it for
// THAT child's profile. Verdicts are cached per (video, profile) in
// video_reviews. Any LLM error or timeout leaves the video unplayable (fail
// closed); errors are not cached, so the next attempt retries.

const crypto = require('crypto');
const llm = require('./llm');
const { kidSafeReason } = require('./kidSafeReason');
const channelCooldown = require('./channelCooldown');
const filter = require('./filter');

const GATED_SOURCES = new Set(['search', 'enrichment']);
const DEFAULT_TIMEOUT_MS = parseInt(process.env.REVIEW_GATE_TIMEOUT_MS, 10) || 8000;
// gate-v2: prompt includes the parent's safety notes (child_profiles.safety_notes).
const PROMPT_VERSION = 'gate-v2';
// Age used when a profile states no age and no other profile does either.
const FALLBACK_AGE = 5;

const KID_NOTICE = "Oops! That video isn't ready yet. Let's watch something else!";

function ensureSchema(dbModule) {
  dbModule.getDb().exec(`
    CREATE TABLE IF NOT EXISTS video_reviews (
      video_id       TEXT    NOT NULL,
      profile_id     INTEGER NOT NULL,
      verdict        TEXT    NOT NULL CHECK (verdict IN ('approved', 'rejected')),
      reason         TEXT,
      tags_json      TEXT,
      age            INTEGER,
      profile_source TEXT,
      prompt_version TEXT,
      reviewed_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (video_id, profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_video_reviews_profile ON video_reviews(profile_id, verdict);
  `);

  // Rules fingerprint per verdict (see rulesFingerprint). Added after gate-v2
  // shipped: gate-v2 verdicts written after the child's safety notes were last
  // set already included those notes, so they are stamped current, not re-checked.
  const raw = dbModule.getDb();
  const hasFp = raw.prepare("SELECT 1 FROM pragma_table_info('video_reviews') WHERE name='rules_fp'").get();
  if (!hasFp) {
    raw.exec('ALTER TABLE video_reviews ADD COLUMN rules_fp TEXT');
    const hasNotesTs = raw.prepare("SELECT 1 FROM pragma_table_info('child_profiles') WHERE name='safety_notes_updated_at'").get();
    if (hasNotesTs) {
      const stamp = raw.prepare(`
        UPDATE video_reviews SET rules_fp = ?
        WHERE profile_id = ? AND rules_fp IS NULL AND prompt_version = ?
          AND reviewed_at >= (SELECT safety_notes_updated_at FROM child_profiles WHERE profile_id = ?)
      `);
      let n = 0;
      for (const { id } of raw.prepare("SELECT id FROM profiles WHERE kind = 'kid'").all()) {
        if (!resolveReviewProfile(dbModule, id).safetyNotes) continue;
        n += stamp.run(rulesFingerprint(dbModule, id), id, PROMPT_VERSION, id).changes;
      }
      console.log(`[ReviewGate] video_reviews: added rules_fp (stamped ${n} gate-v2 verdict(s) as current)`);
    }
  }

  // Parent overrides: a verdict a parent set by hand for one child. It is
  // authoritative — never re-checked when the rules fingerprint changes, and
  // never overwritten by the LLM, the nightly, or the re-review script.
  const hasOverride = raw.prepare("SELECT 1 FROM pragma_table_info('video_reviews') WHERE name='parent_override'").get();
  if (!hasOverride) {
    raw.exec('ALTER TABLE video_reviews ADD COLUMN parent_override INTEGER NOT NULL DEFAULT 0');
    console.log('[ReviewGate] video_reviews: added parent_override');
  }
  // Rows a parent wrote by hand (profile_source 'parent') are overrides too.
  const flagged = raw.prepare("UPDATE video_reviews SET parent_override = 1 WHERE profile_source = 'parent' AND parent_override = 0").run().changes;
  if (flagged) console.log(`[ReviewGate] video_reviews: flagged ${flagged} parent-written verdict(s) as parent overrides`);
  raw.exec(`
    CREATE TABLE IF NOT EXISTS parent_override_log (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id         TEXT    NOT NULL,
      profile_id       INTEGER NOT NULL,
      verdict          TEXT    NOT NULL,
      source           TEXT    NOT NULL,
      previous_verdict TEXT,
      previous_reason  TEXT,
      ip               TEXT,
      user_agent       TEXT,
      created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_parent_override_log_created ON parent_override_log(created_at);
  `);
}

const prepared = new WeakSet();
// Create the table on first use, so scripts and the cron work without a
// separate migration step (server.js also calls ensureSchema at startup).
function ready(dbModule) {
  const raw = dbModule.getDb();
  if (!prepared.has(raw)) { ensureSchema(dbModule); prepared.add(raw); }
  return raw;
}

function isGated(video) {
  if (!video) return true;
  return video.needs_llm_review === 1 || GATED_SOURCES.has(video.discovery_source);
}

// ── Profiles ────────────────────────────────────────────────────────────────

function childProfiles(dbModule) {
  return dbModule.getDb().prepare(`
    SELECT p.id AS profile_id, cp.markdown, cp.safety_notes
    FROM profiles p
    LEFT JOIN child_profiles cp ON cp.profile_id = p.id
    WHERE p.kind = 'kid'
    ORDER BY p.id
  `).all().map(r => {
    const markdown = r.markdown && r.markdown.trim() ? r.markdown.trim() : null;
    const safetyNotes = r.safety_notes && r.safety_notes.trim() ? r.safety_notes.trim() : null;
    return { profileId: r.profile_id, markdown, safetyNotes, age: llm.ageFromProfile(markdown) };
  });
}

/**
 * The youngest child with a stated age, or null if no profile states one.
 */
function youngestProfile(dbModule) {
  const aged = childProfiles(dbModule).filter(p => p.age != null);
  if (aged.length === 0) return null;
  return aged.reduce((a, b) => (b.age < a.age ? b : a));
}

/**
 * Which profile text and age to judge a video against for `profileId`.
 * - the profile's own markdown when it has one;
 * - otherwise the youngest child's profile (fail safe, never an older default);
 * - otherwise no profile text, and the prompt's young-child fallback.
 * Age: stated in the profile, else the youngest stated age, else FALLBACK_AGE.
 * Safety notes: always the profile's own parent-written notes when it has any,
 * else the youngest child's (never dropped because the markdown is empty).
 */
function resolveReviewProfile(dbModule, profileId) {
  const all = childProfiles(dbModule);
  const youngest = youngestProfile(dbModule);
  const own = all.find(p => p.profileId === Number(profileId));

  const safetyNotes = own?.safetyNotes || youngest?.safetyNotes
    || (all.find(p => p.safetyNotes) || {}).safetyNotes || null;

  if (own && own.markdown) {
    return {
      profileId: own.profileId,
      markdown: own.markdown,
      safetyNotes,
      age: own.age ?? youngest?.age ?? FALLBACK_AGE,
      source: 'profile',
    };
  }
  if (youngest) {
    return { profileId: Number(profileId) || null, markdown: youngest.markdown, safetyNotes, age: youngest.age, source: 'youngest' };
  }
  return { profileId: Number(profileId) || null, markdown: null, safetyNotes, age: FALLBACK_AGE, source: 'fallback' };
}

// A parent's own verdict: flagged parent_override, or written by a parent
// directly (profile_source 'parent', e.g. rows added by hand before the flag).
function isParentVerdict(row) {
  return !!row && (row.parent_override === 1 || row.profile_source === 'parent');
}

// ── Rules fingerprint ───────────────────────────────────────────────────────

/**
 * Identifies the rules a verdict was made under for this child: the gate's
 * prompt version plus the parent's safety notes that apply to the child. A
 * parent editing the notes (or a prompt version bump) changes it, so that
 * child's verdicts go stale and each video is re-checked lazily at its next
 * play — never in bulk. The engagement profile text is deliberately left out:
 * the weekly rewrite changes it and must not invalidate every verdict.
 */
function rulesFingerprint(dbModule, profileId) {
  const notes = resolveReviewProfile(dbModule, profileId).safetyNotes || '';
  const h = crypto.createHash('sha256').update(`${PROMPT_VERSION}\n${notes}`).digest('hex').slice(0, 16);
  return `${PROMPT_VERSION}:${h}`;
}

function isCurrent(dbModule, verdictRow, profileId) {
  // A parent's own decision never goes stale.
  if (isParentVerdict(verdictRow)) return true;
  return !!verdictRow && !!verdictRow.rules_fp && verdictRow.rules_fp === rulesFingerprint(dbModule, profileId);
}

// ── Verdict cache ───────────────────────────────────────────────────────────

function getVerdict(dbModule, videoId, profileId) {
  return ready(dbModule).prepare(
    'SELECT * FROM video_reviews WHERE video_id = ? AND profile_id = ?'
  ).get(videoId, profileId) || null;
}

function saveVerdict(dbModule, { videoId, profileId, verdict, reason, tags, age, profileSource, rulesFp }) {
  ready(dbModule).prepare(`
    INSERT INTO video_reviews (video_id, profile_id, verdict, reason, tags_json, age, profile_source, prompt_version, rules_fp, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(video_id, profile_id) DO UPDATE SET
      verdict = excluded.verdict, reason = excluded.reason, tags_json = excluded.tags_json,
      age = excluded.age, profile_source = excluded.profile_source,
      prompt_version = excluded.prompt_version, rules_fp = excluded.rules_fp, reviewed_at = CURRENT_TIMESTAMP
    WHERE video_reviews.parent_override = 0 AND COALESCE(video_reviews.profile_source, '') != 'parent'
  `).run(videoId, profileId, verdict, reason || null, JSON.stringify(tags || []), age ?? null, profileSource || null, PROMPT_VERSION,
    rulesFp === undefined ? rulesFingerprint(dbModule, profileId) : rulesFp);
}

// ── Parent override ─────────────────────────────────────────────────────────

const PARENT_ALLOW_REASON = 'Parent override';
const PARENT_BLOCK_REASON = 'Blocked by parent';

/**
 * Record a parent's decision for ONE child: an authoritative verdict (flagged
 * parent_override, profile_source 'parent') plus a log row. Only that child's
 * row changes; the other child and the global videos.status are untouched.
 */
function setParentOverride(dbModule, { videoId, profileId, verdict, source, ip = null, userAgent = null }) {
  if (!['approved', 'rejected'].includes(verdict)) throw new Error('verdict must be approved or rejected');
  const raw = ready(dbModule);
  const prev = getVerdict(dbModule, videoId, profileId);
  const reason = verdict === 'approved' ? PARENT_ALLOW_REASON : PARENT_BLOCK_REASON;
  raw.transaction(() => {
    // The rest of the app (feed, search, stream) only lists globally approved
    // videos, so an allow also approves it globally. The other child still
    // gets their own per-child check (fail closed) before it plays for them.
    if (verdict === 'approved') {
      raw.prepare("UPDATE videos SET status = 'approved', rejection_reason = NULL WHERE video_id = ? AND status != 'approved'").run(videoId);
    }
    raw.prepare(`
      INSERT INTO video_reviews (video_id, profile_id, verdict, reason, tags_json, age, profile_source, prompt_version, rules_fp, parent_override, reviewed_at)
      VALUES (?, ?, ?, ?, ?, NULL, 'parent', ?, NULL, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(video_id, profile_id) DO UPDATE SET
        verdict = excluded.verdict, reason = excluded.reason, profile_source = 'parent',
        prompt_version = excluded.prompt_version, rules_fp = NULL, parent_override = 1, reviewed_at = CURRENT_TIMESTAMP
    `).run(videoId, profileId, verdict, reason, prev?.tags_json || '[]', PROMPT_VERSION);
    raw.prepare(`
      INSERT INTO parent_override_log (video_id, profile_id, verdict, source, previous_verdict, previous_reason, ip, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(videoId, profileId, verdict, source || 'unknown', prev?.verdict || null, prev?.reason || null, ip, userAgent);
  })();
  console.log(`[ParentOverride] ${verdict} video=${videoId} profile=${profileId} source=${source} ip=${ip || '-'} (was ${prev ? `${prev.verdict}: ${prev.reason || ''}` : 'unreviewed'})`);
}

function listParentOverrides(dbModule, limit = 100) {
  return ready(dbModule).prepare(`
    SELECT l.*, v.title, p.name AS profile_name
    FROM parent_override_log l
    LEFT JOIN videos v ON v.video_id = l.video_id
    LEFT JOIN profiles p ON p.id = l.profile_id
    ORDER BY l.id DESC LIMIT ?
  `).all(limit);
}

/**
 * Why this child can't play this video, in words for the parent. Read-only:
 * uses the stored verdict and never calls the LLM.
 */
function describeBlock(dbModule, videoId, profileId) {
  const video = dbModule.getVideoById(videoId);
  if (!video) return null;
  const v = getVerdict(dbModule, videoId, profileId);
  if (isParentVerdict(v)) {
    return v.verdict === 'approved' ? 'Already allowed by a parent.' : 'A parent blocked this video for this child.';
  }
  if (v && v.verdict === 'rejected') return v.reason || 'The safety check said it isn\'t right for this child.';
  if (video.status !== 'approved') {
    return video.rejection_reason
      ? `Not approved: ${video.rejection_reason}`
      : `Not approved yet (status: ${video.status}).`;
  }
  return 'The safety check couldn\'t finish for this video, so it was kept blocked to be safe.';
}

/**
 * The blocked video's card for the kid's blocked screen: title, thumbnail and
 * a kid-safe version of the reason it was blocked for this child, so a parent glancing over sees it
 * without the passcode. Preview and Allow still need the passcode.
 */
function blockedCard(dbModule, videoId, profileId) {
  const v = dbModule.getVideoById(videoId);
  if (!v) return null;
  const kid = dbModule.getProfile ? dbModule.getProfile(Number(profileId)) : null;
  return {
    video_id: v.video_id, title: v.title, thumbnail_url: v.thumbnail_url, channel_name: v.channel_name,
    // Kids can read this one: neutral wording only. The raw reason is shown
    // to the parent after the passcode.
    reason: kidSafeReason(describeBlock(dbModule, videoId, profileId), kid?.name),
  };
}

// ── Transcript word-count rules ─────────────────────────────────────────────

/**
 * Does this video's transcript trip a transcript_count rule for this child
 * (all-profile rules plus the child's own)? Null when there's no transcript.
 */
function transcriptBlock(dbModule, video, profileId) {
  if (!video || !video.transcript) return null;
  return filter.transcriptHit(video, dbModule.getFilterRules(Number(profileId)));
}

// Record the rule's verdict for this child (never over a parent's), so feeds
// hide it and the parent sees the reason.
function saveTranscriptVerdict(dbModule, videoId, profileId, hit) {
  saveVerdict(dbModule, { videoId, profileId: Number(profileId), verdict: 'rejected', reason: hit.reason, tags: [], profileSource: 'transcript_rule' });
}

// ── Review ──────────────────────────────────────────────────────────────────

const inFlight = new Map();

/**
 * Review `video` for `profileId`, using the cached verdict when there is one.
 *
 * @returns {Promise<{ verdict: 'approved'|'rejected'|'error', reason: string|null, tags: string[], cached: boolean, error?: string }>}
 */
async function reviewForProfile(dbModule, video, profileId, opts = {}) {
  const { force = false, timeoutMs = DEFAULT_TIMEOUT_MS, review = llm.runLlmReviewStrict } = opts;
  const cached = getVerdict(dbModule, video.video_id, profileId);
  // A parent's decision wins, even over a forced re-review.
  if (isParentVerdict(cached)) {
    return { verdict: cached.verdict, reason: cached.reason, tags: JSON.parse(cached.tags_json || '[]'), cached: true, parentOverride: true };
  }
  // Transcript word-count rule: blocks without an LLM call.
  const hit = transcriptBlock(dbModule, video, profileId);
  if (hit) {
    saveTranscriptVerdict(dbModule, video.video_id, profileId, hit);
    return { verdict: 'rejected', reason: hit.reason, tags: [], cached: false };
  }
  if (!force) {
    if (cached && isCurrent(dbModule, cached, profileId)) {
      return { verdict: cached.verdict, reason: cached.reason, tags: JSON.parse(cached.tags_json || '[]'), cached: true };
    }
  }

  const key = `${video.video_id}|${profileId}|${force ? 'f' : ''}`;
  if (inFlight.has(key)) return inFlight.get(key);

  const p = (async () => {
    const who = resolveReviewProfile(dbModule, profileId);
    const rulesFp = rulesFingerprint(dbModule, profileId);
    try {
      const result = await review(video, {
        childProfile: who.markdown,
        safetyNotes: who.safetyNotes,
        age: who.age,
        // Open-YouTube videos get the strict prompt; parent-approved channel
        // videos the same prompt the nightly ingest uses (with transcript).
        strict: isGated(video),
        timeoutMs,
      });
      const verdict = result.approved ? 'approved' : 'rejected';
      saveVerdict(dbModule, {
        videoId: video.video_id, profileId, verdict,
        reason: result.approved ? null : (result.reason || 'not appropriate'),
        tags: result.tags, age: who.age, profileSource: who.source, rulesFp,
      });
      if (result.approved && result.tags && result.tags.length > 0) {
        dbModule.insertVideoTags(video.video_id, result.tags);
      }
      return { verdict, reason: result.approved ? null : (result.reason || null), tags: result.tags || [], cached: false };
    } catch (err) {
      console.error(`[ReviewGate] review failed for ${video.video_id} (profile ${profileId}), keeping it unplayable:`, err.message);
      return { verdict: 'error', reason: null, tags: [], cached: false, error: err.message };
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

/**
 * Can `profileId` play `videoId` right now? Every approved video — search,
 * enrichment, channel-whitelist, manually approved — needs a verdict for this
 * child made under the current rules fingerprint. If it has one, that verdict
 * decides (no LLM call). If it's missing or stale, ONE review runs now, is
 * cached with the current fingerprint, and decides. Errors fail closed.
 *
 * @returns {Promise<{ playable: boolean, reason?: 'not_found'|'not_approved'|'rejected'|'review_failed' }>}
 */
async function checkPlayable(dbModule, videoId, profileId, opts = {}) {
  const video = dbModule.getVideoById(videoId);
  if (!video) return { playable: false, reason: 'not_found' };
  // A parent's per-child decision decides, whatever the global status says.
  const override = getVerdict(dbModule, videoId, profileId);
  if (isParentVerdict(override)) {
    return override.verdict === 'approved' ? { playable: true } : { playable: false, reason: 'rejected' };
  }
  if (video.status !== 'approved') return { playable: false, reason: 'not_approved' };
  // A transcript that trips a word-count rule blocks, even over an approval
  // cached before the transcript arrived. No transcript: the normal check.
  const hit = transcriptBlock(dbModule, video, profileId);
  if (hit) {
    saveTranscriptVerdict(dbModule, videoId, profileId, hit);
    return { playable: false, reason: 'rejected' };
  }

  const r = await reviewForProfile(dbModule, video, profileId, opts);
  if (r.verdict === 'approved') return { playable: true };
  return { playable: false, reason: r.verdict === 'rejected' ? 'rejected' : 'review_failed' };
}

/**
 * Playable for this profile without calling the LLM (used to vet suggestions):
 * approved, and approved for this child under the current rules. A suggestion
 * must play straight away, so it never needs a review at tap time.
 */
function isPlayableCached(dbModule, video, profileId) {
  if (!video || video.status !== 'approved') return false;
  const v = getVerdict(dbModule, video.video_id, profileId);
  return !!v && v.verdict === 'approved' && isCurrent(dbModule, v, profileId);
}

/**
 * Drop videos this child has a cached 'rejected' verdict for. Unreviewed gated
 * videos stay listed; the play gate reviews them when tapped.
 */
function hideRejectedFor(dbModule, profileId, videos) {
  if (!profileId || !Array.isArray(videos) || videos.length === 0) return videos;
  const ids = videos.map(v => v.video_id);
  const ph = ids.map(() => '?').join(',');
  const rejected = new Set(ready(dbModule).prepare(
    `SELECT video_id FROM video_reviews WHERE profile_id = ? AND verdict = 'rejected' AND video_id IN (${ph})`
  ).all(profileId, ...ids).map(r => r.video_id));
  return rejected.size ? videos.filter(v => !rejected.has(v.video_id)) : videos;
}

/**
 * Review search results for the searching child before they're returned.
 * Gated results without a verdict are reviewed in parallel (bounded by
 * `budget` and `concurrency`); rejected and failed ones are dropped. Gated
 * results beyond the budget stay listed and are reviewed when tapped.
 */
async function gateSearchResults(dbModule, profileId, videos, opts = {}) {
  const { budget = 20, concurrency = 10 } = opts;
  const out = new Map(videos.map(v => [v.video_id, true]));
  const toReview = [];
  for (const v of videos) {
    const row = dbModule.getVideoById(v.video_id);
    if (!row || row.status !== 'approved') { out.set(v.video_id, false); continue; }
    if (!isGated(row)) continue;
    const cached = getVerdict(dbModule, row.video_id, profileId);
    if (cached) { out.set(v.video_id, cached.verdict === 'approved'); continue; }
    if (toReview.length < budget) toReview.push(row);
  }

  let i = 0;
  const worker = async () => {
    while (i < toReview.length) {
      const row = toReview[i++];
      const r = await reviewForProfile(dbModule, row, profileId, opts);
      out.set(row.video_id, r.verdict === 'approved');
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, toReview.length) }, worker));
  return videos.filter(v => out.get(v.video_id));
}

// ── Suggestion ──────────────────────────────────────────────────────────────

const STOPWORDS = new Set(('a an and are as at be by for from has have how i in is it its of on or that the this to was what when where who why will with you your my me we our new best video videos full episode part official ' +
  'kids kid funny vs').split(' '));

function titleKeywords(title) {
  return (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w))
    .sort((a, b) => b.length - a.length)
    .slice(0, 4);
}

function parentBlocked(dbModule, profileId) {
  const raw = dbModule.getDb();
  const channels = new Set(raw.prepare(
    'SELECT channel_id FROM channels WHERE profile_id = ? AND whitelisted = 0'
  ).all(profileId).map(r => r.channel_id));
  const videos = new Set(raw.prepare(
    "SELECT value FROM filter_rules WHERE rule_type = 'video_block' AND (profile_id = ? OR profile_id IS NULL)"
  ).all(profileId).map(r => r.value));
  return { channels, videos };
}

function toCard(v) {
  return {
    video_id: v.video_id,
    title: v.title,
    channel_id: v.channel_id,
    channel_name: v.channel_name,
    thumbnail_url: v.thumbnail_url,
    duration_seconds: v.duration_seconds,
  };
}

/**
 * Up to `limit` already-playable videos for this child, on a similar topic to
 * the blocked one when possible, each from a different channel. Never from a
 * channel the parent blocked or one on a variety-limit cooldown for this child
 * (see channelCooldown). Never calls the LLM.
 */
function findSuggestions(dbModule, blockedVideoId, profileId, { limit = 3, now = Date.now() } = {}) {
  const raw = dbModule.getDb();
  const blocked = dbModule.getVideoById(blockedVideoId);
  const blocks = parentBlocked(dbModule, profileId);
  const locked = channelCooldown.lockedChannels(dbModule, profileId, now);
  // Channels the parent thinned out of discovery (feed_cap): never offered when
  // removed, and at most `cap` from the set in one list of suggestions.
  const thin = channelCooldown.feedRestrictions(dbModule, profileId);
  let pickedThin = 0;

  // Already approved for this child under the current rules: plays instantly.
  const readyNow = (v) => isPlayableCached(dbModule, v, profileId);
  // A parent-approved channel video nobody has rejected for this child is also
  // offered; it gets its one lazy check when tapped (still fail closed).
  const likely = (v) => {
    if (!v || v.status !== 'approved' || isGated(v)) return false;
    const r = getVerdict(dbModule, v.video_id, profileId);
    return !r || r.verdict !== 'rejected';
  };
  const picked = [];
  const pickedChannels = new Set();
  const ok = (v) => v && v.video_id !== blockedVideoId
    && !blocks.channels.has(v.channel_id)
    && !blocks.videos.has(v.video_id)
    && !locked.has(v.channel_id)
    && !pickedChannels.has(v.channel_id)
    && !(thin && thin.removed.has(v.channel_id))
    && !(thin && thin.limited.has(v.channel_id) && pickedThin >= thin.cap)
    && (readyNow(v) || likely(v));

  // Prefer videos already approved under the current rules, then channel videos.
  const score = (v) => (readyNow(v) ? 0 : 1) * 2 + (isGated(v) ? 1 : 0);
  const rank = (rows) => rows.sort((a, b) => score(a) - score(b));
  const take = (rows) => {
    for (const v of rank(rows.filter(Boolean))) {
      if (picked.length >= limit) return;
      if (!ok(v)) continue;
      picked.push(toCard(v));
      pickedChannels.add(v.channel_id);
      if (thin && thin.limited.has(v.channel_id)) pickedThin++;
    }
  };

  // 1. Shared topic tags (the blocked video's own tags, or tags the reviewer gave it).
  const tags = new Set(dbModule.getVideoTags(blockedVideoId));
  const verdict = getVerdict(dbModule, blockedVideoId, profileId);
  if (verdict && verdict.tags_json) {
    try { JSON.parse(verdict.tags_json).forEach(t => tags.add(t)); } catch { /* ignore */ }
  }
  if (tags.size > 0) {
    const tagList = [...tags];
    const ph = tagList.map(() => '?').join(',');
    take(raw.prepare(`
      SELECT v.*, COUNT(*) AS shared
      FROM video_tags vt JOIN videos v ON v.video_id = vt.video_id
      WHERE vt.tag IN (${ph}) AND v.status = 'approved' AND v.video_id != ?
      GROUP BY v.video_id
      ORDER BY shared DESC, RANDOM()
      LIMIT 60
    `).all(...tagList, blockedVideoId));
  }

  // 2. Title keywords against the approved library.
  for (const word of titleKeywords(blocked?.title)) {
    if (picked.length >= limit) break;
    take(dbModule.searchApprovedVideos(profileId, word).map(r => dbModule.getVideoById(r.video_id)));
  }

  // 3. Anything from the child's own feed.
  if (picked.length < limit) take(dbModule.getApprovedFeed(profileId, 0, 30, [blockedVideoId]));
  return picked;
}

/** One suggestion (the blocked-video screen's "How about this one?"). */
function findSuggestion(dbModule, blockedVideoId, profileId, opts = {}) {
  return findSuggestions(dbModule, blockedVideoId, profileId, { ...opts, limit: 1 })[0] || null;
}

module.exports = {
  KID_NOTICE,
  PROMPT_VERSION,
  ensureSchema,
  isGated,
  youngestProfile,
  resolveReviewProfile,
  getVerdict,
  saveVerdict,
  setParentOverride,
  isParentVerdict,
  transcriptBlock,
  saveTranscriptVerdict,
  listParentOverrides,
  describeBlock,
  blockedCard,
  PARENT_ALLOW_REASON,
  PARENT_BLOCK_REASON,
  rulesFingerprint,
  isCurrent,
  reviewForProfile,
  checkPlayable,
  isPlayableCached,
  hideRejectedFor,
  gateSearchResults,
  findSuggestion,
  findSuggestions,
  titleKeywords,
};
