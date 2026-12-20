// Grown-up feed for Front Row's Web tab: the newest videos from a grown-up
// profile's picked channels, read straight from each channel's YouTube RSS.
// Shorts are dropped. Per-channel results are cached for 30 minutes, at most 6 channels are
// fetched at once, a failing channel is skipped, and the whole call returns
// what it has by the deadline.
//
// buildAdultFeed() adds two things on top, fetched in parallel with the RSS
// and bound by the same deadline:
//   - lives: streams live right now on those channels (Invidious, confirmed with
//     YouTube videos.list, 2 per channel round-robin, 10-min cache)
//   - a music flag per channel (most recent uploads in YouTube category 10 Music,
//     cached 7 days in the DB)
const rss = require('./rss');
const db = require('./db');

const CACHE_TTL_MS = 30 * 60 * 1000;
const LIVE_TTL_MS = 10 * 60 * 1000;
const MUSIC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 6;
const LIVES_PER_CHANNEL = 2;
const DEADLINE_MS = 15 * 1000;
const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 200;

const cache = new Map();     // channel_id -> { videos, expiresAt }
const liveCache = new Map(); // channel_id -> { videos, expiresAt }

const invidiousUrl = () => process.env.INVIDIOUS_URL || 'http://invidious:3000';

async function getJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.replace(/key=[^&]+/, 'key=***')}`);
  return res.json();
}

// ── Shared Invidious video shape (search + lives) ───────────────────────────

function toInt(n) {
  const v = typeof n === 'number' ? n : parseInt(n, 10);
  return Number.isFinite(v) ? Math.round(v) : null;
}

// Invidious often rewrites thumbnails to its own (compose-internal) host, which
// the TV can't reach, so always point at YouTube's image CDN.
const thumbFor = id => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

// Live now. Invidious often reports liveNow:false for streams that are on
// (seen on the /streams tab for 24/7 streams); a stream that's on has no length
// yet (lengthSeconds 0) and isn't upcoming. Ended streams and VODs have a length.
function isLiveItem(it) {
  if (!it || it.isUpcoming || it.premiere) return false;
  return it.liveNow === true || (it.lengthSeconds !== undefined && it.lengthSeconds !== null && Number(it.lengthSeconds) === 0);
}

function invidiousCard(it, channel) {
  const live = isLiveItem(it);
  const duration = toInt(it.lengthSeconds);
  return {
    video_id: it.videoId,
    title: it.title || '',
    channel_id: (channel && channel.channel_id) || it.authorId || null,
    channel_name: (channel && channel.channel_name) || it.author || '',
    thumbnail_url: thumbFor(it.videoId),
    published_at: it.published ? new Date(it.published * 1000).toISOString() : null,
    duration_seconds: live || !duration ? null : duration,
    live,
  };
}

// Shorts: under a minute, or anything pointing at /shorts/. Live streams report
// lengthSeconds 0 and are never Shorts.
function isShortItem(it) {
  if (isLiveItem(it)) return false;
  const d = toInt(it.lengthSeconds);
  if (d !== null && d < 60) return true;
  return [it.url, it.videoUrl, it.link].some(u => typeof u === 'string' && /\/shorts\//.test(u));
}

// ── RSS feed ────────────────────────────────────────────────────────────────

async function channelVideos(channelId) {
  const hit = cache.get(channelId);
  if (hit && hit.expiresAt > Date.now()) return hit.videos;
  const xml = await rss.fetchChannelFeed(channelId);
  if (!xml) throw new Error(`RSS fetch failed for ${channelId}`);
  const videos = await rss.parseRssFeed(xml);
  cache.set(channelId, { videos, expiresAt: Date.now() + CACHE_TTL_MS });
  return videos;
}

function toCard(v, channel) {
  return {
    video_id: v.video_id,
    title: v.title,
    channel_id: channel.channel_id,
    channel_name: channel.channel_name || v.channel_name || '',
    thumbnail_url: v.thumbnail_url || null,
    published_at: v.published_at || null,
    live: false, // RSS can't tell; anything live now shows up in `lives` instead
  };
}

// Run fn(channel) over channels, `concurrency` at a time, until done or the
// deadline. Returns the items collected so far (a copy, so late workers can't
// change it). fn returns an array of items; a throwing channel is skipped.
async function pool(channels, fn, { deadlineMs, concurrency, label }) {
  const collected = [];
  const queue = [...channels];

  async function worker() {
    while (queue.length) {
      const channel = queue.shift();
      try {
        collected.push(...await fn(channel));
      } catch (err) {
        console.error(`[AdultFeed] ${label}: skipping channel ${channel.channel_id}: ${err.message}`);
      }
    }
  }

  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, deadlineMs); });
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, worker);
  await Promise.race([Promise.all(workers), deadline]);
  clearTimeout(timer);
  return collected.slice();
}

const timeOf = v => { const t = Date.parse(v.published_at); return Number.isNaN(t) ? 0 : t; };
function newestUnique(list) {
  const seen = new Set();
  return list
    .sort((a, b) => timeOf(b) - timeOf(a))
    .filter(v => (seen.has(v.video_id) ? false : seen.add(v.video_id)));
}

/**
 * Merge the RSS of `channels` into one newest-first list of `limit` videos.
 * Never throws: failed channels are skipped; on the deadline the channels
 * done so far are used.
 */
async function buildFeed(channels, { limit = DEFAULT_LIMIT, deadlineMs = DEADLINE_MS, concurrency = CONCURRENCY } = {}) {
  const collected = await pool(channels, async channel => {
    const videos = await channelVideos(channel.channel_id);
    return videos.filter(v => !v.is_short).map(v => toCard(v, channel)); // no Shorts on the TV
  }, { deadlineMs, concurrency, label: 'rss' });
  return newestUnique(collected).slice(0, limit);
}

// ── Live now ────────────────────────────────────────────────────────────────

async function channelLives(channel, timeoutMs) {
  const hit = liveCache.get(channel.channel_id);
  if (hit && hit.expiresAt > Date.now()) return hit.videos;
  const data = await getJson(`${invidiousUrl()}/api/v1/channels/${encodeURIComponent(channel.channel_id)}/streams`, timeoutMs);
  const items = Array.isArray(data) ? data : (data && Array.isArray(data.videos) ? data.videos : []);
  const videos = items
    .filter(it => it && it.videoId && isLiveItem(it)) // see isLiveItem: liveNow alone misses 24/7 streams
    .map(it => invidiousCard(it, channel));
  liveCache.set(channel.channel_id, { videos, expiresAt: Date.now() + LIVE_TTL_MS });
  return videos;
}

// isLiveItem() also catches upcoming streams Invidious doesn't flag (they have
// no length yet either), so candidates are confirmed with YouTube videos.list:
// only liveBroadcastContent "live" counts. 1 unit per 50 ids; each verdict is
// cached 10 minutes.
const verdictCache = new Map(); // video_id -> { live, expiresAt }

/**
 * Map video_id -> is it live right now (YouTube's word), or null when YouTube
 * can't be asked (no API key, or the call failed): callers then keep the
 * zero-length heuristic.
 */
async function confirmLive(videoIds, timeoutMs = DEADLINE_MS) {
  const out = new Map();
  const need = [];
  for (const id of new Set(videoIds)) {
    const hit = verdictCache.get(id);
    if (hit && hit.expiresAt > Date.now()) out.set(id, hit.live);
    else need.push(id);
  }
  if (!need.length) return out;
  if (!process.env.YOUTUBE_API_KEY) return null;
  try {
    for (let i = 0; i < need.length; i += 50) {
      const batch = need.slice(i, i + 50);
      const url = `${YT_VIDEOS_URL}?part=snippet&maxResults=50&id=${batch.map(encodeURIComponent).join(',')}&key=${encodeURIComponent(process.env.YOUTUBE_API_KEY)}`;
      const data = await getJson(url, timeoutMs);
      const verdicts = new Map(batch.map(id => [id, false])); // not returned (gone/private) = not live
      for (const item of data.items || []) verdicts.set(item.id, !!item.snippet && item.snippet.liveBroadcastContent === 'live');
      for (const [id, live] of verdicts) {
        verdictCache.set(id, { live, expiresAt: Date.now() + LIVE_TTL_MS });
        out.set(id, live);
      }
    }
  } catch (err) {
    console.error(`[AdultFeed] lives: YouTube videos.list failed, using the zero-length rule: ${err.message}`);
    return null;
  }
  return out;
}

/**
 * Keep the cards YouTube confirms live; leave non-live cards alone. Falls back
 * to keeping every card when YouTube can't answer within timeoutMs.
 */
async function keepConfirmedLive(cards, timeoutMs) {
  const flagged = cards.filter(c => c.live).map(c => c.video_id);
  if (!flagged.length) return cards;
  const ms = Math.max(1, timeoutMs);
  const verdicts = await within(confirmLive(flagged, ms), ms, null);
  if (!verdicts) return cards;
  return cards.filter(c => !c.live || verdicts.get(c.video_id) === true);
}

// At most `perChannel` per channel, newest first within a channel, interleaved
// across channels so one channel with many 24/7 streams can't fill the row.
// Channels are ordered by their newest live. `list` must be newest first.
function roundRobin(list, perChannel) {
  const groups = new Map();
  for (const v of list) {
    const g = groups.get(v.channel_id) || [];
    if (!groups.has(v.channel_id)) groups.set(v.channel_id, g);
    if (g.length < perChannel) g.push(v);
  }
  const out = [];
  for (let r = 0; r < perChannel; r++) for (const g of groups.values()) if (g[r]) out.push(g[r]);
  return out;
}

/**
 * Streams live right now on `channels`, confirmed with YouTube when possible,
 * at most LIVES_PER_CHANNEL per channel, round-robin across channels. Never
 * throws; finishes within deadlineMs.
 */
async function buildLives(channels, { deadlineMs = DEADLINE_MS, concurrency = CONCURRENCY, perChannel = LIVES_PER_CHANNEL } = {}) {
  const started = Date.now();
  const collected = await pool(channels, ch => channelLives(ch, deadlineMs), { deadlineMs, concurrency, label: 'lives' });
  const candidates = newestUnique(collected);
  const confirmed = await keepConfirmedLive(candidates, deadlineMs - (Date.now() - started));
  return roundRobin(confirmed, perChannel);
}

// ── Music channels ──────────────────────────────────────────────────────────

const MUSIC_TAG = /^(music|musica|música|musique|musik)$/i;

const MUSIC_CATEGORY = '10';
const RECENT_PER_CHANNEL = 10;
const YT_VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

async function musicFromYouTube(ids, timeoutMs) {
  const out = new Map();
  const owner = new Map(); // video id -> channel id
  const counts = new Map();  // channel id -> { music, all }, only channels whose RSS loaded
  await Promise.all(ids.map(async id => {
    try {
      const recent = (await channelVideos(id)).slice(0, RECENT_PER_CHANNEL);
      counts.set(id, { music: 0, all: 0 });
      for (const v of recent) if (v.video_id) owner.set(v.video_id, id);
    } catch (err) { /* no RSS: left undecided (not cached), retried next time */ }
  }));
  const vids = [...owner.keys()];
  for (let i = 0; i < vids.length; i += 50) {
    const batch = vids.slice(i, i + 50);
    const url = `${YT_VIDEOS_URL}?part=snippet&maxResults=50&id=${batch.map(encodeURIComponent).join(',')}&key=${encodeURIComponent(process.env.YOUTUBE_API_KEY)}`;
    const data = await getJson(url, timeoutMs);
    for (const item of data.items || []) {
      const c = counts.get(owner.get(item.id));
      if (!c) continue;
      c.all++;
      if (item.snippet && String(item.snippet.categoryId) === MUSIC_CATEGORY) c.music++;
    }
  }
  for (const [id, c] of counts) out.set(id, c.all > 0 && c.music * 2 > c.all);
  return out;
}

async function musicFromInvidious(ids, timeoutMs) {
  const out = new Map();
  await Promise.all(ids.map(async id => {
    try {
      const info = await getJson(`${invidiousUrl()}/api/v1/channels/${encodeURIComponent(id)}`, timeoutMs);
      const tags = [].concat(info.tags || [], info.genre || []);
      out.set(id, / - Topic$/.test(info.author || '') || tags.some(t => MUSIC_TAG.test(String(t).trim())));
    } catch (err) {
      console.error(`[AdultFeed] music: Invidious channel info failed for ${id}: ${err.message}`);
    }
  }));
  return out;
}

/**
 * Map channel_id -> music bool: true when most of the channel's recent RSS
 * uploads (up to 10) are in YouTube category 10 (Music). Channel topicDetails
 * were too noisy (science channels tagged Music). Cached per channel for 7 days
 * in the DB; videos.list costs 1 unit per 50 videos.
 * Falls back to Invidious channel info when there's no API key or the API fails.
 * Unknown channels (both sources failed) read false and aren't cached.
 */
async function musicFlags(channelIds, { timeoutMs = DEADLINE_MS } = {}) {
  const flags = new Map();
  const fresh = Date.now() - MUSIC_TTL_MS;
  for (const row of db.getChannelMusic(channelIds)) {
    if (row.checked_at > fresh) flags.set(row.channel_id, !!row.music);
  }
  const missing = channelIds.filter(id => !flags.has(id));
  if (!missing.length) return flags;

  let found = null, source = 'youtube';
  if (process.env.YOUTUBE_API_KEY) {
    try { found = await musicFromYouTube(missing, timeoutMs); }
    catch (err) { console.error(`[AdultFeed] music: YouTube videos.list failed: ${err.message}`); }
  }
  if (!found) { found = await musicFromInvidious(missing, timeoutMs); source = 'invidious'; }

  for (const [id, music] of found) {
    db.setChannelMusic(id, music, source);
    flags.set(id, music);
  }
  for (const id of missing) if (!flags.has(id)) flags.set(id, false);
  return flags;
}

// Resolve `promise`, or `fallback` once deadlineMs passes (the work keeps
// going in the background and still fills its cache).
function within(promise, deadlineMs, fallback) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), deadlineMs); });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/**
 * The whole grown-up feed: { channels, videos, lives }. RSS, live streams and
 * music flags run in parallel under one deadline. Never throws.
 */
async function buildAdultFeed(channels, { limit = DEFAULT_LIMIT, deadlineMs = DEADLINE_MS, concurrency = CONCURRENCY } = {}) {
  const [videos, lives, music] = await Promise.all([
    buildFeed(channels, { limit: MAX_LIMIT + limit, deadlineMs, concurrency }),
    buildLives(channels, { deadlineMs, concurrency }),
    within(musicFlags(channels.map(c => c.channel_id), { timeoutMs: deadlineMs }), deadlineMs, new Map()),
  ]);
  const liveIds = new Set(lives.map(v => v.video_id));
  return {
    channels: channels.map(c => ({
      channel_id: c.channel_id,
      channel_name: c.channel_name,
      thumbnail_url: c.thumbnail_url,
      music: music.get(c.channel_id) === true,
    })),
    videos: videos.filter(v => !liveIds.has(v.video_id)).slice(0, limit),
    lives,
  };
}

function clearCache() { cache.clear(); liveCache.clear(); verdictCache.clear(); }

module.exports = {
  buildFeed, buildLives, buildAdultFeed, musicFlags, confirmLive, keepConfirmedLive, roundRobin,
  invidiousCard, isShortItem, isLiveItem, getJson, invidiousUrl, clearCache,
  LIVES_PER_CHANNEL, CACHE_TTL_MS, LIVE_TTL_MS, MUSIC_TTL_MS, CONCURRENCY, DEADLINE_MS, DEFAULT_LIMIT, MAX_LIMIT,
};
