// Interleaves a scored feed pool to hit a target enrichment ratio, with a
// growth guarantee, per-channel cap, and gaming backfill. Pure function.
const { GROWTH_MIN_PER_PAGE, TOPIC_CAP } = require('./feedConstants');

function composeFeed(pool, opts) {
  const {
    ratio,
    limit,
    isGaming,
    isGrowth,
    perChannelCap = 2,
    growthMinPerPage = GROWTH_MIN_PER_PAGE,
    topicsOf = () => [],
    topicCap = TOPIC_CAP,
  } = opts;

  // Partition, preserving input (score) order.
  const gaming = [];
  const growth = [];
  const alternatives = [];
  for (const v of pool) {
    if (isGaming(v)) gaming.push(v);
    else if (isGrowth(v)) growth.push(v);
    else alternatives.push(v);
  }

  const enrichmentSlots = Math.round(limit * ratio);

  // Build the enrichment pick list: guaranteed growth first, then alternatives,
  // then any leftover growth — each in score order.
  // Keep the full ordered list rather than truncating to enrichmentSlots: the
  // caps below skip candidates as they go, and a truncated list would leave the
  // page with nothing to fall back to but more of what was just capped.
  const guaranteedGrowth = growth.slice(0, Math.min(growthMinPerPage, enrichmentSlots));
  const remainingGrowth = growth.slice(guaranteedGrowth.length);
  const enrichmentPicks = [...guaranteedGrowth, ...alternatives, ...remainingGrowth];

  // Interleave: walk the page positions, placing an enrichment pick at evenly
  // spaced slots, gaming otherwise. Channel cap applied as we go; if a pick is
  // capped out, fall through to the other bucket.
  // Topic cap: no single topic may own more than topicCap of the page. The
  // gaming share is already governed by the enrichment ratio, so callers pass
  // no topics for gaming videos — this guards everything else, where nothing
  // otherwise stops one runaway interest (space, dinosaurs, whatever) from
  // taking every slot.
  const result = [];
  const channelCount = new Map();
  const topicCount = new Map();
  const maxPerTopic = Math.max(1, Math.ceil(limit * topicCap));
  let ei = 0;
  const channelOk = (v) => (channelCount.get(v.channel_id) || 0) < perChannelCap;
  const topicOk = (v) => topicsOf(v).every(t => (topicCount.get(t) || 0) < maxPerTopic);
  const canPlace = (v) => channelOk(v) && topicOk(v);
  const place = (v) => {
    result.push(v);
    channelCount.set(v.channel_id, (channelCount.get(v.channel_id) || 0) + 1);
    for (const t of new Set(topicsOf(v))) topicCount.set(t, (topicCount.get(t) || 0) + 1);
  };
  const nextFrom = (arr, idxRef) => {
    while (idxRef.i < arr.length) {
      const v = arr[idxRef.i++];
      if (canPlace(v)) return v;
    }
    return null;
  };
  const gRef = { i: 0 }, eRef = { i: 0 };

  const enrichStride = enrichmentSlots > 0 ? limit / enrichmentSlots : Infinity;
  for (let pos = 0; pos < limit; pos++) {
    const wantEnrich = enrichmentPicks.length > 0 &&
      ei < enrichmentSlots &&
      Math.floor(pos / enrichStride) >= ei;
    let v = null;
    if (wantEnrich) { v = nextFrom(enrichmentPicks, eRef); if (v) ei++; }
    if (!v) { v = nextFrom(gaming, gRef); }
    if (!v) { v = nextFrom(enrichmentPicks, eRef); if (v) ei++; } // enrichment backfill
    if (!v) break; // pool exhausted under channel cap
    place(v);
  }

  // Backfill to a full page from any remaining pool videos (in score order),
  // honoring the channel cap. Prevents a short page when one bucket is
  // channel-capped but other eligible videos remain in the pool. The topic cap
  // is deliberately relaxed here — it is a preference for variety, not a reason
  // to serve a half-empty feed.
  if (result.length < limit) {
    const placed = new Set(result.map(v => v.video_id));
    for (const v of pool) {
      if (result.length >= limit) break;
      if (placed.has(v.video_id) || !channelOk(v)) continue;
      place(v);
      placed.add(v.video_id);
    }
  }

  return result;
}

module.exports = { composeFeed };
