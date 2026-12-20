'use strict';

// Transcript word-count rules (filter_rules.rule_type = 'transcript_count'):
// block a video whose transcript says a word stem `threshold` or more times.
//
// - All-profile rule (profile_id NULL): the video is rejected outright
//   (videos.status, like the keyword filter), so it leaves every kid's feed.
//   If a parent has already allowed it for one child, that allow wins: the
//   global status is left alone and the other children get a per-child block.
// - One-child rule: a per-child 'rejected' verdict in video_reviews.
// The play gate (reviewGate.checkPlayable) also checks at tap time, so a
// transcript that arrives after a video was approved still blocks it.
//
// Search and enrichment videos come in without transcripts; createFetcher()
// fetches them in the background, a couple at a time, and storeTranscript()
// re-applies the rules when one lands.

const filter = require('./filter');
const reviewGate = require('./reviewGate');

const { countStem, collapseRepeats, transcriptHit } = filter;

function kidProfiles(dbModule) {
  return dbModule.getDb().prepare("SELECT id FROM profiles WHERE kind = 'kid' ORDER BY id").all().map(r => r.id);
}

/**
 * Apply transcript_count rules to one stored video. Idempotent.
 * @returns {{ action: 'none'|'rejected'|'per_child', reason?: string, profiles?: number[] }}
 */
function applyToVideo(dbModule, videoId) {
  const video = dbModule.getVideoById(videoId);
  if (!video || !video.transcript || video.status === 'rejected') return { action: 'none' };
  const rules = dbModule.getFilterRules().filter(r => r.rule_type === 'transcript_count');
  if (rules.length === 0) return { action: 'none' };

  const kids = kidProfiles(dbModule);
  const globalHit = transcriptHit(video, rules.filter(r => r.profile_id == null));
  if (globalHit) {
    const parentAllowed = kids.some(pid => {
      const v = reviewGate.getVerdict(dbModule, videoId, pid);
      return reviewGate.isParentVerdict(v) && v.verdict === 'approved';
    });
    if (!parentAllowed) {
      dbModule.updateVideoStatus(videoId, 'rejected', globalHit.reason);
      return { action: 'rejected', reason: globalHit.reason };
    }
  }

  const changed = [];
  let reason = null;
  for (const pid of kids) {
    const v = reviewGate.getVerdict(dbModule, videoId, pid);
    if (reviewGate.isParentVerdict(v)) continue;
    const hit = reviewGate.transcriptBlock(dbModule, video, pid);
    if (!hit) continue;
    reason = reason || hit.reason;
    if (v && v.verdict === 'rejected' && v.reason === hit.reason) continue;
    reviewGate.saveTranscriptVerdict(dbModule, videoId, pid, hit);
    changed.push(pid);
  }
  return changed.length ? { action: 'per_child', profiles: changed, reason } : { action: 'none' };
}

/** Save a freshly fetched transcript on the video row and re-apply the rules. */
function storeTranscript(dbModule, videoId, transcript) {
  if (!transcript) return { action: 'none' };
  dbModule.getDb().prepare('UPDATE videos SET transcript = ? WHERE video_id = ?').run(transcript, videoId);
  const out = applyToVideo(dbModule, videoId);
  if (out.action !== 'none') console.log(`[Transcript] ${videoId}: ${out.reason} → ${out.action}${out.profiles ? ` (profiles ${out.profiles.join(',')})` : ''}`);
  return out;
}

/**
 * Background transcript fetcher: a small queue that runs `concurrency` yt-dlp
 * fetches at once. Skips videos that already have a transcript, unknown
 * videos, and ones tried within `retryAfterMs` (no captions → don't keep asking).
 */
function createFetcher({ db: dbModule, fetchVideoData, concurrency = 2, retryAfterMs = 24 * 60 * 60 * 1000, maxQueue = 200 } = {}) {
  const queue = [];
  const tried = new Map(); // video_id → last attempt (ms)
  let active = 0;
  let waiters = [];

  const settle = () => {
    if (active === 0 && queue.length === 0) { waiters.forEach(r => r()); waiters = []; }
  };

  const pump = () => {
    while (active < concurrency && queue.length > 0) {
      const id = queue.shift();
      active++;
      (async () => {
        try {
          const data = await fetchVideoData(id);
          if (data && data.transcript) storeTranscript(dbModule, id, data.transcript);
        } catch (err) {
          console.warn(`[Transcript] fetch failed for ${id}:`, err.message);
        } finally {
          active--;
          pump();
          settle();
        }
      })();
    }
  };

  function enqueue(videoIds) {
    const now = Date.now();
    let n = 0;
    for (const id of new Set(videoIds || [])) {
      if (!id || queue.includes(id) || queue.length >= maxQueue) continue;
      const last = tried.get(id);
      if (last && now - last < retryAfterMs) continue;
      const row = dbModule.getVideoById(id);
      if (!row || row.transcript || row.status === 'rejected') continue;
      tried.set(id, now);
      queue.push(id);
      n++;
    }
    if (tried.size > 5000) {
      for (const [id, t] of tried) if (now - t >= retryAfterMs) tried.delete(id);
    }
    pump();
    return n;
  }

  function idle() {
    if (active === 0 && queue.length === 0) return Promise.resolve();
    return new Promise(r => waiters.push(r));
  }

  return { enqueue, idle, get pending() { return queue.length + active; } };
}

let shared = null;
/** The app-wide fetcher (search results and enrichment imports). */
function backgroundFetcher() {
  // Never shell out to yt-dlp from the test suite; tests pass their own fetcher.
  if (process.env.NODE_ENV === 'test') return { enqueue: () => 0, idle: async () => {}, pending: 0 };
  if (!shared) {
    shared = createFetcher({
      db: require('./db'),
      fetchVideoData: require('./ytdlp').fetchVideoData,
      concurrency: parseInt(process.env.TRANSCRIPT_FETCH_CONCURRENCY, 10) || 2,
    });
  }
  return shared;
}

module.exports = { countStem, collapseRepeats, transcriptHit, applyToVideo, storeTranscript, createFetcher, backgroundFetcher };
