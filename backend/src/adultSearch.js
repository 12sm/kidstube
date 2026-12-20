// Grown-up search for Front Row: open YouTube search through the local
// Invidious instance (no YouTube API quota), no kid review gate, Shorts dropped.
// Live streams matching the query come first (up to MAX_LIVE, confirmed with
// YouTube when possible), then regular results. One 8 s deadline for the whole lookup; results cached 10 minutes
// per query. Nothing here is written to the DB, so it can never reach a kid.
const { invidiousCard, isShortItem, getJson, invidiousUrl, keepConfirmedLive } = require('./adultFeed');

const SEARCH_TTL_MS = 10 * 60 * 1000;
const SEARCH_TIMEOUT_MS = 8 * 1000;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;
const MAX_LIVE = 5;
const MAX_CACHED_QUERIES = 200;

const cache = new Map(); // normalized query -> { videos, expiresAt }

const normalize = q => String(q || '').trim().toLowerCase().replace(/\s+/g, ' ');

function cards(items) {
  return (Array.isArray(items) ? items : [])
    .filter(it => it && it.type === 'video' && it.videoId && !isShortItem(it))
    .map(it => invidiousCard(it));
}

/**
 * Search Invidious for `q`. Resolves to up to `limit` videos; throws when the
 * main Invidious search fails (the route turns that into a 502).
 */
async function search(q, { limit = DEFAULT_LIMIT, timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
  const key = normalize(q);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.videos.slice(0, limit);

  const started = Date.now();
  const url = `${invidiousUrl()}/api/v1/search?q=${encodeURIComponent(key)}&type=video&page=1`;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Invidious search timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  const [main, live] = await Promise.allSettled([
    Promise.race([getJson(url, timeoutMs), deadline]),
    Promise.race([getJson(`${url}&features=live`, timeoutMs), deadline]),
  ]).finally(() => clearTimeout(timer));
  if (main.status === 'rejected') throw main.reason;

  const lives = live.status === 'fulfilled' ? cards(live.value).filter(v => v.live).slice(0, MAX_LIVE) : [];
  const seen = new Set();
  const merged = [...lives, ...cards(main.value)]
    .filter(v => (seen.has(v.video_id) ? false : seen.add(v.video_id)));
  // Zero-length "lives" may really be upcoming: ask YouTube (adultFeed.confirmLive)
  // in the time left; unconfirmed ones are dropped, a failed check keeps them.
  const videos = (await keepConfirmedLive(merged, timeoutMs - (Date.now() - started))).slice(0, MAX_LIMIT);

  if (cache.size >= MAX_CACHED_QUERIES) cache.delete(cache.keys().next().value);
  cache.set(key, { videos, expiresAt: Date.now() + SEARCH_TTL_MS });
  return videos.slice(0, limit);
}

function clearCache() { cache.clear(); }

module.exports = { search, clearCache, SEARCH_TTL_MS, SEARCH_TIMEOUT_MS, DEFAULT_LIMIT, MAX_LIMIT, MAX_LIVE };
