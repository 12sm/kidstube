require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

const db = require('./db');
const auth = require('./auth');
const cron = require('./cron');
const { backfillChannel } = require('./cron');
const youtube = require('./youtube');
const filter = require('./filter');
const recommendations = require('./recommendations');
const { runDailyInsightsPass, runWeeklyConsolidationPass } = require('./insights');
const childProfile = require('./childProfile');
const { extractSearchQuery } = require('./llm');
const { fetchVideoData } = require('./ytdlp');
const offlineBuild = require('./offlineBuild');
const innertube = require('./innertube');
const dash = require('./dash');
const { spawn } = require('child_process');
const path       = require('path');
const fs = require('fs');
const jobDryRun  = require('./jobDryRun');
const dietMonitor = require('./dietMonitor');
const feedComposer = require('./feedComposer');
const feedC = require('./feedConstants');
const reviewGate = require('./reviewGate');
const transcriptRules = require('./transcriptRules');
const channelCooldown = require('./channelCooldown');
const taper = require('./taper');
const adultFeed = require('./adultFeed');
const adultSearch = require('./adultSearch');
const syncStatus = require('./syncStatus');
const { parentOverrideRouter, adminOverrideHandler } = require('./parentOverride');


const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3001;

// Allow Chrome's Private Network Access (needed for snippets on HTTPS pages to reach localhost)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  next();
});

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(express.text({ type: 'text/plain', limit: '10mb' })); // for no-cors snippet posts
app.use(cookieParser());

// Initialize database on startup
db.migrate();
reviewGate.ensureSchema(db);

// Start cron scheduler (only when run as the server, not when a test requires the app)
if (require.main === module) cron.scheduleJob();

// ── Jobs ─────────────────────────────────────────────────────────────────────

const DRY_RUN_FNS = {
  'nightly':         jobDryRun.dryRunNightly,
  'channel-audit':   jobDryRun.dryRunChannelAudit,
  'backfill-tag':    jobDryRun.dryRunBackfillTag,
  'backfill-reeval': jobDryRun.dryRunBackfillReeval,
};

const SCRIPT_MAP = {
  'nightly':         ['nightly.js'],
  'channel-audit':   ['audit-channels.js'],
  'backfill-tag':    ['backfill-llm.js', 'a'],
  'backfill-reeval': ['backfill-llm.js', 'b'],
};

let activeJobStream = null;

// ── Health ──────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'KidsTube Backend', version: '1.0.0' });
});

// ── Admin Auth Middleware ────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  const token = req.cookies?.admin_token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    jwt.verify(token, process.env.JWT_SECRET || 'fallback_secret');
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session' });
  }
}

// ── Kid-only guard ──────────────────────────────────────────────────────────
// Grown-up profiles exist only to feed Front Row (/api/adult/*). Kid endpoints
// refuse a grown-up profile id so nothing kid-side (history, interests, search
// verdicts, offline flags) ever gets written or read for one.
function kidOnly(pick) {
  return (req, res, next) => {
    const id = parseInt(pick(req));
    if (id && db.isAdultProfile(id)) {
      return res.status(403).json({ error: 'Grown-up profiles are not available in the kids app' });
    }
    next();
  };
}
const kidParam = kidOnly(req => req.params.profileId);
const kidQuery = kidOnly(req => req.query.profile_id);
const kidBody  = kidOnly(req => req.body?.profile_id);

// ── Auth Routes ──────────────────────────────────────────────────────────────
app.get('/auth/google/:profileId', (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const profile = db.getProfile(profileId);
  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  const authUrl = auth.getAuthUrl(profileId);
  res.redirect(authUrl);
});

app.get('/auth/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.redirect(`/admin/profiles?error=${encodeURIComponent(error)}`);
  }

  if (!code || !state) {
    return res.status(400).json({ error: 'Missing code or state' });
  }

  const profileId = parseInt(state);
  try {
    await auth.exchangeCodeForTokens(code, profileId);

    // Immediately sync subscriptions for this profile
    const profile = db.getProfile(profileId);
    if (profile) {
      try {
        await cron.syncSubscriptions(profile);
      } catch (err) {
        console.error('Subscription sync after OAuth failed:', err.message);
      }
    }

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/admin/profiles?connected=1`);
  } catch (err) {
    console.error('OAuth callback error:', err);
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/admin/profiles?error=${encodeURIComponent(err.message)}`);
  }
});

// ── Admin Login ──────────────────────────────────────────────────────────────
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  if (!password || password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Incorrect password' });
  }

  const token = jwt.sign(
    { admin: true },
    process.env.JWT_SECRET || 'fallback_secret',
    { expiresIn: '24h' }
  );

  res.cookie('admin_token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000
  });

  res.json({ ok: true });
});

app.get('/api/admin/me', requireAdmin, (req, res) => {
  res.json({ ok: true });
});

// ── Public API Routes ────────────────────────────────────────────────────────

// Kid profiles only (iPad profile picker, Front Row's kid list). Grown-ups never appear here.
app.get('/api/profiles', (req, res) => {
  const profiles = db.getProfiles().map(p => ({
    id: p.id,
    name: p.name,
    google_connected: !!(p.google_refresh_token)
  }));
  res.json({ profiles });
});

// ── Sync health ─────────────────────────────────────────────────────────────
// Per kid: is the Google token still good, is the saved YouTube login still
// reading history, and one plain alert sentence (or null). Read by the parent
// area banner and Front Row's Today screen. Kids only; no tokens or cookies.
app.get('/api/sync-status', (req, res) => {
  try {
    res.json({ profiles: syncStatus.report() });
  } catch (err) {
    console.error('[SyncStatus] report failed:', err.message);
    res.status(500).json({ error: 'Could not read sync status' });
  }
});

// ── Grown-up profiles (Front Row's Web tab) ─────────────────────────────────

app.get('/api/adult/profiles', (req, res) => {
  res.json({ profiles: db.getAdultProfiles().map(p => ({ id: p.id, name: p.name })) });
});

// Newest videos from a grown-up's picked (whitelisted) channels, straight from
// their RSS feeds. Never written to the videos table, so nothing here can reach
// a kid's feed, search or channel pages.
app.get('/api/adult/feed/:profileId', async (req, res) => {
  const profile = db.getProfile(parseInt(req.params.profileId));
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  if (profile.kind !== 'adult') return res.status(403).json({ error: 'Not a grown-up profile' });
  const limit = Math.min(Math.max(parseInt(req.query.limit) || adultFeed.DEFAULT_LIMIT, 1), adultFeed.MAX_LIMIT);
  const channels = db.getWhitelistedChannels(profile.id);
  res.json(await adultFeed.buildAdultFeed(channels, { limit }));
});

// Front Row's "Favorite channel": the channel is picked for this grown-up, so its new videos
// reach their feed (and Today). Grown-up profiles only; KidsTube listens on 127.0.0.1 alone.
// Unfavoriting in Front Row leaves the pick alone (it may have been picked here first).
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
app.post('/api/adult/channels/:profileId', (req, res) => {
  const profile = db.getProfile(parseInt(req.params.profileId));
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  if (profile.kind !== 'adult') return res.status(403).json({ error: 'Not a grown-up profile' });
  const channelId = String((req.body || {}).channel_id || '');
  if (!CHANNEL_ID.test(channelId)) return res.status(400).json({ error: 'channel_id must be a YouTube channel id' });
  const name = String((req.body || {}).channel_name || '').slice(0, 200) || null;
  const known = db.getChannelsForProfile(profile.id).find(c => c.channel_id === channelId);
  db.upsertChannel({ channel_id: channelId, profile_id: profile.id, channel_name: name || (known && known.channel_name) || null,
    thumbnail_url: (known && known.thumbnail_url) || null, whitelisted: 1 });
  db.updateChannelWhitelist(channelId, profile.id, 1);
  adultFeed.clearCache();
  res.json({ ok: true, added: !(known && known.whitelisted) });
});

// Open search for a grown-up (Invidious, no review gate, no Shorts). Never
// written to the videos table. Invidious down -> 502 and Front Row hides the row.
app.get('/api/adult/search/:profileId', async (req, res) => {
  const profile = db.getProfile(parseInt(req.params.profileId));
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  if (profile.kind !== 'adult') return res.status(403).json({ error: 'Not a grown-up profile' });
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'q is required' });
  const limit = Math.min(Math.max(parseInt(req.query.limit) || adultSearch.DEFAULT_LIMIT, 1), adultSearch.MAX_LIMIT);
  try {
    res.json({ videos: await adultSearch.search(q, { limit }) });
  } catch (err) {
    console.error('[AdultSearch] Invidious search failed:', err.message);
    res.status(502).json({ error: 'Search is unavailable right now' });
  }
});

// Get approved video feed for a profile
app.get('/api/feed/:profileId', kidParam, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  const seenIds = req.query.seen
    ? req.query.seen.split(',').map(s => s.trim()).filter(Boolean).slice(0, 500)
    : [];

  // Fetch a larger pool so the composer has room to interleave. Exclude
  // already-seen IDs so load-more never repeats (seen-exclusion stays in SQL).
  const raw = db.getApprovedFeed(profileId, 0, limit * 5, seenIds);

  // Classify the pool and compose with adaptive enrichment.
  const enrichmentInfo = dietMonitor.getEnrichmentRatio(profileId);
  // Guarantee enrichment candidates are present: getApprovedFeed's gaming-dominated
  // score can leave zero non-gaming videos in the top slice, starving the composer.
  const enrichmentPool = db.getEnrichmentCandidates(profileId, limit * feedC.ENRICHMENT_POOL_FACTOR, seenIds);
  const seenInRaw = new Set(raw.map(v => v.video_id));
  // Channels on a variety-limit cooldown for this child stay out of the feed
  // until they open again (he couldn't play them anyway).
  // Channels the parent thinned out (feed_cap) are capped here too: at most
  // that many from the restricted set per load, none if the cap is 0.
  const pool = channelCooldown.capRestricted(db, profileId, channelCooldown.withoutLocked(db, profileId,
    [...raw, ...enrichmentPool.filter(v => !seenInRaw.has(v.video_id))]));
  const poolIds = pool.map(v => v.video_id);
  const gamingSet = new Set(db.getGamingVideoIds(poolIds));
  const growthChannels = new Set(db.getEnrichmentChannelIds(profileId));
  const topicMap = db.getVideoTopics(poolIds);

  // A taper plan holds this child's taper channels at today's share of the page:
  // compose the rest without them, then spread the taper videos through it.
  const taperPlan = taper.currentPlan(db, profileId);
  const isTaper = v => taperPlan && taperPlan.channels.has(v.channel_id);
  let taperPool = [];
  if (taperPlan) {
    const extra = taper.candidates(db, profileId, taperPlan.channels, limit * 2, seenIds);
    const inPool = new Set(pool.map(v => v.video_id));
    taperPool = channelCooldown.capRestricted(db, profileId, channelCooldown.withoutLocked(db, profileId,
      [...pool.filter(isTaper), ...extra.filter(v => !inPool.has(v.video_id))]));
  }

  let videos = feedComposer.composeFeed(taperPlan ? pool.filter(v => !isTaper(v)) : pool, {
    ratio: enrichmentInfo.ratio,
    limit,
    isGaming: v => gamingSet.has(v.video_id),
    isGrowth: v => v.discovery_source === 'enrichment' || growthChannels.has(v.channel_id),
    perChannelCap: 2,
    // Gaming's share is set by the enrichment ratio, so leave gaming videos
    // untopped; cap every other topic so one interest can't take the page.
    topicsOf: v => (gamingSet.has(v.video_id) ? [] : (topicMap.get(v.video_id) || [])),
  });

  if (taperPlan) {
    videos = taper.applyToPage(videos, { channels: taperPlan.channels, share: taperPlan.share, limit, extra: taperPool });
  }

  console.log(`[Feed] profile=${profileId}${taperPlan ? ` taper=${taperPlan.share.toFixed(2)}` : ''} ratio=${enrichmentInfo.ratio.toFixed(2)} gaming=${enrichmentInfo.gamingFraction.toFixed(2)} window=${enrichmentInfo.windowSize}`);
  // Hide search/enrichment videos the review gate already rejected for this child.
  res.json({ videos: reviewGate.hideRejectedFor(db, profileId, videos), limit, enrichment: enrichmentInfo });
});

// Get approved videos for a specific channel
app.get('/api/channel/:channelId', (req, res) => {
  const { channelId } = req.params;
  const page = parseInt(req.query.page) || 0;
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);

  const raw = db.getApprovedVideosByChannel(channelId, page, limit);
  // With a kid's profile, hide the ones already turned down for that kid
  // (tapping one only shows "Oops, not ready"). has_more is from the raw page.
  const profileId = parseInt(req.query.profile_id) || null;
  const videos = profileId ? reviewGate.hideRejectedFor(db, profileId, raw) : raw;

  // Get channel info from DB
  const channels = db.getAllChannels();
  const channel = channels.find(c => c.channel_id === channelId) || null;

  res.json({ videos, channel, page, limit, has_more: raw.length === limit });
});

// Get related/up-next videos for a video
app.get('/api/related/:videoId', kidQuery, (req, res) => {
  const { videoId } = req.params;
  const profileId = parseInt(req.query.profile_id);

  if (profileId) {
    // Ask for extra so dropping cooldown-locked channels still fills the list.
    const videos = channelCooldown.capRestricted(db, profileId, channelCooldown.withoutLocked(db, profileId,
      recommendations.getRecommendedVideos(db, videoId, profileId, 30))).slice(0, 15);
    return res.json({ videos: reviewGate.hideRejectedFor(db, profileId, videos) });
  }

  // Fallback: no profile context — use legacy related query
  const videos = db.getRelatedVideos(videoId);
  res.json({ videos });
});

// Get subscriptions/channels list for a profile
app.get('/api/subscriptions/:profileId', kidParam, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const channels = db.getWhitelistedChannels(profileId);
  res.json({ channels });
});

// Get single video metadata
app.get('/api/video/:videoId', (req, res) => {
  const { videoId } = req.params;
  const video = db.getVideoById(videoId);
  if (!video) return res.status(404).json({ error: 'Video not found' });
  res.json({ video });
});

// Review gate: may this child play this video? Every approved video (search,
// enrichment, channel, manual) needs a verdict for the watching child under the
// current rules fingerprint (gate version + that child's safety notes). Missing
// or stale → one LLM check now, cached; current → no LLM call. Anything that fails review, or any review error/timeout, is
// not playable, and the kid gets a friendly notice plus an approved suggestion.
app.get('/api/playable/:videoId', async (req, res) => {
  const { videoId } = req.params;
  const profileId = parseInt(req.query.profile_id) || reviewGate.youngestProfile(db)?.profileId || null;
  if (!profileId) {
    return res.json({ playable: false, reason: 'no_profile', notice: reviewGate.KID_NOTICE, suggestion: null });
  }
  // Grown-up profile: no kid review gate, no LLM call.
  if (db.isAdultProfile(profileId)) return res.json({ playable: true });
  let result;
  try {
    result = await reviewGate.checkPlayable(db, videoId, profileId);
  } catch (err) {
    console.error(`[Playable] gate check failed for ${videoId}:`, err.message);
    result = { playable: false, reason: 'review_failed' };
  }
  if (result.playable) {
    // Safe to play; now the variety limit. A channel he's watched too much of
    // lately is locked until it opens again (unless a parent let this one through).
    let cool = null;
    try { cool = channelCooldown.videoStatus(db, profileId, videoId); } catch (err) {
      console.error(`[Playable] cooldown check failed for ${videoId}:`, err.message);
    }
    if (!cool || channelCooldown.usePass(profileId, videoId)) return res.json({ playable: true });
    let suggestions = [];
    try { suggestions = reviewGate.findSuggestions(db, videoId, profileId, { limit: 3 }); } catch (err) {
      console.error(`[Playable] suggestions failed for ${videoId}:`, err.message);
    }
    const v = db.getVideoById(videoId);
    const unlockAt = new Date(cool.unlock_at).toISOString();
    return res.json({
      playable: false,
      reason: 'channel_cooldown',
      unlock_at: unlockAt,
      notice: channelCooldown.KID_NOTICE,
      suggestion: suggestions[0] || null,
      suggestions,
      blocked: { video_id: v.video_id, title: v.title, thumbnail_url: v.thumbnail_url, channel_name: v.channel_name },
      cooldown: { channel_name: cool.channel_name, unlock_at: unlockAt },
    });
  }

  let suggestion = null;
  try { suggestion = reviewGate.findSuggestion(db, videoId, profileId); } catch (err) {
    console.error(`[Playable] suggestion failed for ${videoId}:`, err.message);
  }
  // The blocked video's card with the reason it was blocked for this child, so
  // a parent glancing over sees what and why. Preview/Allow need the passcode.
  let blocked = null;
  try { blocked = reviewGate.blockedCard(db, videoId, profileId); } catch (err) {
    console.error(`[Playable] blocked card failed for ${videoId}:`, err.message);
  }
  res.json({ playable: false, reason: result.reason, notice: reviewGate.KID_NOTICE, suggestion, blocked });
});

// Parent button on the kid's blocked screen: passcode (checked here, rate
// limited) → why it was blocked → allow for this child only.
app.use('/api/parent', parentOverrideRouter({ db }));

// Get a stream URL for a video (used by Roku channel)
// Innertube for format metadata (init/index ranges, codecs), Invidious for unthrottled CDN URLs.
// Invidious companion handles BotGuard attestation + PO token generation.
const INVIDIOUS_URL = 'http://invidious:3000';
const streamCache = new Map();
const STREAM_CACHE_TTL_MS = 25 * 60 * 1000;
const HLS_CACHE_TTL_MS = 30 * 60 * 1000;

// Resolve a YouTube CDN URL via Invidious (follows companion redirect chain)
async function resolveInvidiousUrl(videoId, itag) {
  const invUrl = `${INVIDIOUS_URL}/latest_version?id=${videoId}&itag=${itag}`;
  const resp = await fetch(invUrl, { redirect: 'manual' });
  const location = resp.headers.get('location');
  if (location && location.includes('googlevideo.com')) return location;
  if (location) {
    const fullUrl = location.startsWith('/') ? `${INVIDIOUS_URL}${location}` : location;
    const resp2 = await fetch(fullUrl, { redirect: 'manual' });
    const location2 = resp2.headers.get('location');
    if (location2 && location2.includes('googlevideo.com')) return location2;
  }
  return null;
}

app.get('/api/stream/:videoId', async (req, res) => {
  const { videoId } = req.params;
  console.log(`[stream] Request for ${videoId}`);
  if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });

  // Same review gate as the web player. Roku sends no profile, so judge for the
  // youngest child.
  // A grown-up profile_id skips the kid review gate (no LLM call).
  const gateProfileId = parseInt(req.query.profile_id) || reviewGate.youngestProfile(db)?.profileId || null;
  const gate = gateProfileId && db.isAdultProfile(gateProfileId)
    ? { playable: true }
    : gateProfileId
      ? await reviewGate.checkPlayable(db, videoId, gateProfileId).catch(() => ({ playable: false }))
      : { playable: false };
  if (!gate.playable) return res.status(403).json({ error: 'Video not available', reason: gate.reason || 'review_failed' });

  const cached = streamCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    // Live stream: YouTube's HLS manifest, played directly by the client.
    if (cached.hlsUrl) {
      return res.json({ url: cached.hlsUrl, type: 'hls', live: true, cached: true });
    }
    // A 360p muxed fallback entry has no DASH metadata: answer its mp4 proxy,
    // not a manifest that would 404.
    if (cached.muxedUrl && !cached.videoMeta) {
      return res.json({ url: `http://${req.headers.host}/api/proxy/${videoId}/muxed`, type: 'mp4', cached: true });
    }
    const manifestUrl = `http://${req.headers.host}/api/manifest/${videoId}`;
    return res.json({ url: manifestUrl, type: 'dash', cached: true });
  }

  // Live videos (and anything with no DASH/muxed stream): ask the ANDROID
  // client for YouTube's HLS manifest. If that fails too, the usual 502.
  const answerHls = async (reason) => {
    try {
      const hlsUrl = await innertube.getLiveHlsUrl(videoId);
      console.log(`[stream] OK ${videoId} hls (${reason})`);
      streamCache.set(videoId, { hlsUrl, expiresAt: Date.now() + HLS_CACHE_TTL_MS });
      return res.json({ url: hlsUrl, type: 'hls', live: true, cached: false });
    } catch (hlsErr) {
      console.error(`[stream] Failed for ${videoId}: ${reason}; hls: ${hlsErr.message}`);
      return res.status(502).json({ error: 'Stream unavailable', detail: reason });
    }
  };

  try {
    const t0 = Date.now();

    // Innertube for metadata + Invidious for URLs — in parallel
    const [innertubeResult, videoUrl, audioUrl] = await Promise.all([
      innertube.getStreamInfo(videoId).catch(err => ({ error: err })),
      resolveInvidiousUrl(videoId, 137).catch(() => null),  // 1080p avc1
      resolveInvidiousUrl(videoId, 140).catch(() => null),  // best m4a audio
    ]);

    if (innertubeResult.error) throw innertubeResult.error;
    if (innertubeResult.isLive) return answerHls('live');

    // Fall back to 720p if 1080p not available
    let resolvedVideoUrl = videoUrl;
    if (!resolvedVideoUrl) {
      resolvedVideoUrl = await resolveInvidiousUrl(videoId, 136).catch(() => null);
    }

    const { formats, durationMs } = innertubeResult;
    const videoItag = resolvedVideoUrl === videoUrl ? 137 : 136;
    const videoMeta = formats.find(f => f.itag === videoItag) || formats.find(f => f.itag === 137) || formats.find(f => f.itag === 136);
    const audioMeta = formats.find(f => f.itag === 140);

    if (!resolvedVideoUrl || !audioUrl || !videoMeta || !audioMeta) {
      // Fallback to 360p muxed mp4
      const muxedUrl = await resolveInvidiousUrl(videoId, 18);
      if (!muxedUrl) throw new Error('No playable stream found');
      console.log(`[stream] OK ${videoId} fallback=360p in ${Date.now() - t0}ms`);
      streamCache.set(videoId, { muxedUrl, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
      const proxyUrl = `http://${req.headers.host}/api/proxy/${videoId}/muxed`;
      return res.json({ url: proxyUrl, type: 'mp4', cached: false });
    }

    console.log(`[stream] OK ${videoId} dash=${videoMeta.height}p in ${Date.now() - t0}ms`);
    streamCache.set(videoId, {
      videoUrl: resolvedVideoUrl, audioUrl, videoMeta, audioMeta, durationMs,
      expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
    });

    const manifestUrl = `http://${req.headers.host}/api/manifest/${videoId}`;
    res.json({ url: manifestUrl, type: 'dash', cached: false });
  } catch (err) {
    return answerHls(err.message);
  }
});

// ── Web/PWA playback fallback ────────────────────────────────────────────────
// The YouTube embed refuses some videos (owner turned embedding off: player
// errors 101/150/153). The web player then asks here for a 360p muxed mp4 that
// it plays in a native <video>. Same review gate as /api/stream: a video the
// child may not play gets no stream. The mp4 is proxied from our own origin so
// it works over https and with byte ranges (iOS needs 206s).
const playCache = new Map(); // videoId -> { url, hls, expiresAt }
const PLAY_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // CDN links last ~6h; a long video must not 404 mid-play
const hlsLib = require('./hls');
// Byte routes re-check cheaply that a kid's cached entry is still approved
// (a later reject/unplayable must stop the bytes, not wait out the TTL).
function playEntryOk(videoId, hit) {
  if (!hit || hit.expiresAt < Date.now()) return false;
  return hit.adult || db.getVideoById(videoId)?.status === 'approved';
}
const PLAY_ITAGS = [136, 137, 134]; // 720p, 1080p, 360p video-only (avc1); audio is itag 140

// Resolve the CDN links + segment indexes for the HLS rendition set. Throws if
// there is no audio or no video track at all.
async function buildPlayHls(videoId) {
  const info = await innertube.getStreamInfo(videoId);
  if (info.isLive) throw new Error('live');
  const meta = itag => info.formats.find(f => f.itag === itag && f.init_range && f.index_range);
  const fetchSidx = async (url, f) => {
    const r = await fetch(url, { headers: { Range: `bytes=${f.index_range.start}-${f.index_range.end}` } });
    if (!r.ok && r.status !== 206) throw new Error(`sidx ${r.status}`);
    return hlsLib.parseSidx(Buffer.from(await r.arrayBuffer()), f.index_range.end);
  };
  const build = async itag => {
    const f = meta(itag);
    if (!f) return null;
    const url = await resolveInvidiousUrl(videoId, itag);
    if (!url) return null;
    return { itag, f, url, segs: await fetchSidx(url, f) };
  };
  const [audio, ...vids] = await Promise.all([140, ...PLAY_ITAGS].map(i => build(i).catch(() => null)));
  const video = vids.filter(Boolean);
  if (!audio || !video.length) throw new Error('no separate video/audio');
  const codec = f => (f.mime_type.match(/codecs="([^"]+)"/) || [])[1];
  const tracks = { a: audio };
  const variants = [];
  for (const v of video) {
    tracks[`v${v.itag}`] = v;
    variants.push({ key: v.itag, width: v.f.width, height: v.f.height, fps: v.f.fps, bandwidth: v.f.bitrate, codecs: codec(v.f) });
  }
  variants.sort((x, y) => (x.height === 720 ? -1 : y.height === 720 ? 1 : y.height - x.height)); // 720p first: iOS starts on the first listed
  return { tracks, master: hlsLib.masterPlaylist('.', variants, { bandwidth: audio.f.bitrate, codecs: codec(audio.f) }), maxHeight: Math.max(...variants.map(v => v.height)) };
}

app.get('/api/play/:videoId', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  const profileId = parseInt(req.query.profile_id) || reviewGate.youngestProfile(db)?.profileId || null;
  const gate = profileId && db.isAdultProfile(profileId)
    ? { playable: true }
    : profileId
      ? await reviewGate.checkPlayable(db, videoId, profileId).catch(() => ({ playable: false }))
      : { playable: false };
  if (!gate.playable) return res.status(403).json({ error: 'Video not available', reason: gate.reason || 'review_failed' });
  try {
    let hit = playCache.get(videoId);
    if (!hit || hit.expiresAt < Date.now()) {
      // 360p muxed mp4 (always tried) + HLS built from the separate 720p/1080p files.
      const [url, hls] = await Promise.all([
        resolveInvidiousUrl(videoId, 18).catch(() => null),
        buildPlayHls(videoId).catch(err => { console.error(`[play] hls failed ${videoId}: ${err.message}`); return null; }),
      ]);
      if (!url && !hls) throw new Error('No stream');
      // A failed/partial HLS build must not stick for hours: retry soon.
      hit = { url, hls, adult: !!(profileId && db.isAdultProfile(profileId)), expiresAt: Date.now() + (hls ? PLAY_CACHE_TTL_MS : STREAM_CACHE_TTL_MS / 25) };
      for (const [k, v] of playCache) if (v.expiresAt < Date.now()) playCache.delete(k);
      playCache.set(videoId, hit);
    }
    const out = { url: hit.url ? `/api/play/${videoId}/media` : null, type: 'mp4' };
    if (hit.hls) out.hlsUrl = `/api/play/${videoId}/hls/master.m3u8`;
    return res.json(out);
  } catch (err) {
    console.error(`[play] No stream for ${videoId}: ${err.message}`);
    res.status(502).json({ error: 'Stream unavailable', detail: err.message });
  }
});

// Bytes for a stream /api/play/:id just approved (404 unless it was resolved first).
app.get('/api/play/:videoId/media', async (req, res) => {
  const hit = playCache.get(req.params.videoId);
  if (!hit?.url || !playEntryOk(req.params.videoId, hit)) return res.status(404).end();
  try { await proxyStream(hit.url, req, res); }
  catch (err) { console.error(`[play] proxy failed ${req.params.videoId}:`, err.message); if (!res.headersSent) res.status(502).end(); }
});

// HLS playlists + bytes. Only reachable after /api/play/:id passed the review
// gate and cached the entry (404 otherwise), same as /media.
app.get('/api/play/:videoId/hls/:file', async (req, res) => {
  const hit = playCache.get(req.params.videoId);
  if (!hit?.hls || !playEntryOk(req.params.videoId, hit)) return res.status(404).end();
  const m = /^(master\.m3u8|(a|v\d+)\.(m3u8|mp4))$/.exec(req.params.file);
  if (!m) return res.status(404).end();
  if (m[1] === 'master.m3u8') {
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    return res.send(hit.hls.master);
  }
  const t = hit.hls.tracks[m[2]];
  if (!t) return res.status(404).end();
  if (m[3] === 'm3u8') {
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    return res.send(hlsLib.mediaPlaylist(`${m[2]}.mp4`, t.f.init_range, t.segs));
  }
  try { await proxyStream(t.url, req, res); }
  catch (err) { console.error(`[play] hls proxy failed ${req.params.videoId}:`, err.message); if (!res.headersSent) res.status(502).end(); }
});

// The player reports "embed refused AND no stream". Re-check here (never trust
// the client), and only then take the video out of the feed. This only ever
// narrows what a child sees: it rejects, never approves.
app.post('/api/play/:videoId/unplayable', async (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  const v = db.getVideoById(videoId);
  if (!v || v.status !== 'approved') return res.json({ rejected: false });
  for (const itag of [18, 136, 137]) {
    const url = await resolveInvidiousUrl(videoId, itag).catch(() => null);
    if (url) return res.json({ rejected: false });
  }
  db.updateVideoStatus(videoId, 'rejected', 'Unplayable: embed refused and no stream');
  playCache.delete(videoId);
  console.log(`[play] ${videoId} rejected as unplayable`);
  res.json({ rejected: true });
});

// Proxy video/audio streams — pipes YouTube CDN bytes through our server to the Roku.
// CDN URLs have ratebypass=yes + PO token from Invidious, so no throttling.
const { Readable } = require('stream');

async function proxyStream(url, req, res) {
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(url, { headers, redirect: 'follow' });
  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) res.set(h, v);
  }
  Readable.fromWeb(upstream.body).pipe(res);
}

// DASH proxy — video or audio by track type
app.get('/api/proxy/:videoId/:track', async (req, res) => {
  const { videoId, track } = req.params;
  const cached = streamCache.get(videoId);
  if (!cached || cached.expiresAt < Date.now()) {
    return res.status(404).end();
  }
  try {
    let url;
    if (track === 'video') url = cached.videoUrl;
    else if (track === 'audio') url = cached.audioUrl;
    else if (track === 'muxed') url = cached.muxedUrl;
    if (!url) return res.status(404).end();
    await proxyStream(url, req, res);
  } catch (err) {
    console.error(`[proxy] Failed ${videoId}/${track}:`, err.message);
    res.status(502).end();
  }
});

// Serve DASH manifest — proxy URLs so Roku fetches through our backend
app.get('/api/manifest/:videoId', (req, res) => {
  const { videoId } = req.params;
  const cached = streamCache.get(videoId);
  if (!cached || cached.expiresAt < Date.now()) {
    return res.status(404).json({ error: 'Stream info not cached — call /api/stream first' });
  }
  if (!cached.videoMeta || !cached.audioMeta) {
    return res.status(404).json({ error: 'No DASH metadata — use muxed fallback' });
  }
  try {
    const v = cached.videoMeta;
    const a = cached.audioMeta;
    const dur = (cached.durationMs / 1000).toFixed(3);
    const baseUrl = `http://${req.headers.host}/api/proxy/${videoId}`;
    const vCodec = (v.mime_type.match(/codecs="([^"]+)"/) || [])[1] || 'avc1.4d401f';
    const aCodec = (a.mime_type.match(/codecs="([^"]+)"/) || [])[1] || 'mp4a.40.2';

    const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"
     type="static"
     mediaPresentationDuration="PT${dur}S"
     minBufferTime="PT1.5S">
  <Period duration="PT${dur}S">
    <AdaptationSet id="1" contentType="video" segmentAlignment="true">
      <Representation id="v0" mimeType="video/mp4" codecs="${esc(vCodec)}"
                      bandwidth="${v.bitrate}" width="${v.width}" height="${v.height}" frameRate="${v.fps || 30}">
        <BaseURL>${esc(baseUrl)}/video</BaseURL>
        <SegmentBase indexRange="${v.index_range.start}-${v.index_range.end}">
          <Initialization range="${v.init_range.start}-${v.init_range.end}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="2" contentType="audio" segmentAlignment="true">
      <Representation id="a0" mimeType="audio/mp4" codecs="${esc(aCodec)}"
                      bandwidth="${a.bitrate}" audioSamplingRate="${a.audio_sample_rate || 44100}">
        <BaseURL>${esc(baseUrl)}/audio</BaseURL>
        <SegmentBase indexRange="${a.index_range.start}-${a.index_range.end}">
          <Initialization range="${a.init_range.start}-${a.init_range.end}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    res.set('Content-Type', 'application/dash+xml');
    res.send(mpd);
  } catch (err) {
    console.error(`[manifest] Build failed for ${videoId}:`, err.message);
    res.status(500).json({ error: 'Manifest generation failed', detail: err.message });
  }
});

// ── Watch History Routes ──────────────────────────────────────────────────────

// Record/update watch progress. Open to grown-up profiles too (Front Row records
// their plays); every write below is keyed by profile_id, so it only touches that
// profile's own rows.
app.post('/api/watch-history', (req, res) => {
  const { profile_id, video_id, progress_seconds, duration_seconds } = req.body;
  if (!profile_id || !video_id) return res.status(400).json({ error: 'Missing required fields' });

  const profileId    = parseInt(profile_id);
  const progressSecs = Math.floor(progress_seconds || 0);
  const durationSecs = Math.floor(duration_seconds || 0);

  // Ignore saves below 15 seconds — filters out scroll-by events and
  // the initial open before YouTube has sent any progress data.
  if (progressSecs < 15) return res.json({ ok: true });

  // Progress saved before this one, so the variety limit can tell when this
  // play crosses the 2-minute mark.
  const prev = db.getWatchHistoryMap(profileId, [video_id])[video_id];
  db.upsertWatchHistory(profileId, video_id, progressSecs, durationSecs);
  db.applyCompletionToInterests(profileId, video_id, progressSecs, durationSecs);
  try {
    channelCooldown.recordProgress(db, {
      profileId, videoId: video_id, prevProgress: prev ? prev.progress_seconds : 0,
      progress: progressSecs, duration: durationSecs,
    });
  } catch (err) {
    console.error(`[ChannelLimit] count failed for ${video_id}:`, err.message);
  }

  res.json({ ok: true });
});

// Get watch history for a profile
app.get('/api/watch-history/:profileId', (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const limit = parseInt(req.query.limit) || 50;
  const history = db.getWatchHistory(profileId, limit);
  res.json({ history });
});

// Remove a single video from watch history
app.delete('/api/watch-history/:profileId/:videoId', kidParam, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { videoId } = req.params;
  db.removeFromHistory(profileId, videoId);
  res.json({ ok: true });
});

// Mark video as not interested: blocks from feed + removes from history
app.post('/api/not-interested', kidBody, (req, res) => {
  const { profile_id, video_id } = req.body;
  if (!profile_id || !video_id) return res.status(400).json({ error: 'Missing required fields' });
  db.blockVideo(parseInt(profile_id), video_id);
  db.removeFromHistory(parseInt(profile_id), video_id);
  db.applyReactionToInterests(parseInt(profile_id), video_id, 'not-interested');
  res.json({ ok: true });
});

// Kid-facing like/dislike reaction
app.post('/api/video/:videoId/react', kidBody, (req, res) => {
  const { videoId } = req.params;
  const { profile_id, reaction } = req.body;
  if (!profile_id || !reaction || !['like', 'dislike'].includes(reaction)) {
    return res.status(400).json({ error: 'profile_id and reaction (like|dislike) required' });
  }
  db.applyReactionToInterests(parseInt(profile_id), videoId, reaction);
  res.json({ ok: true });
});

// Parent admin like/dislike reaction (same logic, separate route for clarity)
app.post('/api/admin/video/:videoId/react', requireAdmin, (req, res) => {
  const { videoId } = req.params;
  const { profile_id, reaction } = req.body;
  if (!profile_id || !reaction || !['like', 'dislike'].includes(reaction)) {
    return res.status(400).json({ error: 'profile_id and reaction (like|dislike) required' });
  }
  db.applyReactionToInterests(parseInt(profile_id), videoId, reaction);
  res.json({ ok: true });
});

// ── Search ───────────────────────────────────────────────────────────────────

const SEARCH_TRANSCRIPT_TOP_N = parseInt(process.env.SEARCH_TRANSCRIPT_TOP_N, 10) || 6;
app.get('/api/search', kidQuery, async (req, res) => {
  const q         = (req.query.q || '').trim();
  const profileId = parseInt(req.query.profile_id);
  const rawSpeech = req.query.raw_speech || null;
  if (!q || !profileId) return res.status(400).json({ error: 'Missing q or profile_id' });

  // Save to search history (with raw speech if voice search)
  db.saveSearchQuery(profileId, q, rawSpeech);

  // 1. Search the full local approved library first (block-aware, whitelist-first)
  const dbResults = db.searchApprovedVideos(profileId, q);

  // 2. Supplement with open YouTube search ONLY when the local library is thin.
  // The YouTube Search API costs 100 quota units/call against a ~10k/day budget
  // (~100 searches/day for the whole household), so calling it on every search —
  // including the repeats that the local library already answers well — exhausts
  // the quota by mid-day and then ALL search silently falls back to local only.
  // Skipping the call when we already have enough local hits keeps the quota for
  // the genuinely new/sparse queries that actually need fresh discovery.
  const LOCAL_RESULT_TARGET = 12;
  let apiResults = [];
  const filterRules = db.getFilterRules(profileId);
  const apiVideos   = dbResults.length >= LOCAL_RESULT_TARGET
    ? []
    : await youtube.searchVideos(q, { open: true, maxResults: 20 });

  for (const video of apiVideos) {
    if (!video.video_id) continue; // channel/playlist results have no video id
    // Already in the DB from a prior search/pipeline run: re-surface it if it
    // was approved, otherwise respect its existing status (rejected/pending).
    // Previously this `continue`d unconditionally, so repeat ("saved") searches
    // dropped every already-known result — and since most search-discovered
    // videos live outside the whitelisted channels that searchApprovedVideos
    // covers, they never came back, collapsing repeat searches to near-zero.
    const existing = db.getVideoById(video.video_id);
    if (existing) {
      if (existing.status === 'approved') apiResults.push(existing);
      continue;
    }
    if (filter.isShort(video) || filter.isLive(video)) continue;
    const filterResult = filter.runFilterPass(video, filterRules);
    if (filterResult.rejected) continue;

    // Stored as approved + needs_llm_review so the nightly run reviews it for
    // every child; it can't play for anyone until the gate approves it for them.
    db.insertVideo({
      ...video,
      transcript:       null,
      channel_thumbnail: null,
      status:           'approved',
      is_recommended:   0,
      source_video_id:  null,
      view_count:       null,
      needs_llm_review: 1,
      discovery_source: 'search',
    });
    apiResults.push(video);
  }

  // Merge: local library hits first, then any new open-YouTube results, deduped
  const seen = new Set(dbResults.map(v => v.video_id));
  const merged = [
    ...dbResults,
    ...apiResults.filter(v => !seen.has(v.video_id)),
  ];

  // Review gate: open-YouTube results are reviewed now, for THIS child, before
  // they're shown. Rejected results and results whose review errored are
  // dropped (fail closed). Anything past the per-search budget stays listed
  // but is still reviewed before it can play (/api/playable).
  let gated;
  try {
    gated = await reviewGate.gateSearchResults(db, profileId, merged);
  } catch (err) {
    console.error('[Search] review gate failed, returning only parent-approved results:', err.message);
    gated = merged.filter(v => !reviewGate.isGated(db.getVideoById(v.video_id)));
  }

  // Fetch transcripts for the top results that don't have one yet, in the
  // background (2 at a time), so the transcript word-count rules can apply at
  // tap time. Never delays the response; a video with no captions is skipped.
  try {
    transcriptRules.backgroundFetcher().enqueue(gated.slice(0, SEARCH_TRANSCRIPT_TOP_N).map(v => v.video_id));
  } catch (err) {
    console.error('[Search] transcript prefetch failed:', err.message);
  }

  // Cooldown-locked channels stay in search (a kid searching that channel by
  // name shouldn't get an empty page), marked with when they open again.
  res.json({ results: channelCooldown.markLocked(db, profileId, gated) });
});

// Voice-to-intent: convert natural speech to search keywords
app.post('/api/search/voice-intent', async (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Missing text' });

  const query = await extractSearchQuery(text.trim());
  res.json({ query });
});

// Whisper STT proxy: accepts raw audio blob, returns transcribed text
app.post('/api/search/transcribe', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' }), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'OpenAI API key required' });
  try {
    const mimeType = req.headers['content-type'] || 'audio/webm';
    const FormData = (await import('form-data')).default;
    const formData = new FormData();
    formData.append('file', req.body, { filename: 'audio.webm', contentType: mimeType });
    formData.append('model', 'whisper-1');
    const axios = require('axios');
    const r = await axios.post('https://api.openai.com/v1/audio/transcriptions', formData, {
      headers: { ...formData.getHeaders(), Authorization: `Bearer ${apiKey}` },
      maxContentLength: 25 * 1024 * 1024,
    });
    res.json({ text: r.data.text || '' });
  } catch (err) {
    console.error('[Transcribe] Failed:', err.response?.data || err.message);
    res.status(500).json({ error: 'Transcription failed' });
  }
});

app.get('/api/search/history', kidQuery, (req, res) => {
  const profileId = parseInt(req.query.profile_id);
  if (!profileId) return res.status(400).json({ error: 'Missing profile_id' });
  const history = db.getSearchHistory(profileId).map(r => r.query);
  res.json({ history });
});

app.delete('/api/search/history/:profileId/:query', kidParam, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const query     = decodeURIComponent(req.params.query);
  db.deleteSearchQuery(profileId, query);
  res.json({ ok: true });
});

app.get('/api/search/suggestions', kidQuery, (req, res) => {
  const q         = (req.query.q || '').trim();
  const profileId = parseInt(req.query.profile_id);
  if (!q || !profileId) return res.json({ suggestions: [] });
  res.json({ suggestions: db.getSearchSuggestions(profileId, q) });
});

// ── Interest Tag Settings ─────────────────────────────────────────────────────

app.get('/api/admin/interests/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const interests = db.getDb().prepare(
    'SELECT tag, weight, source, last_seen FROM profile_interests WHERE profile_id = ? ORDER BY weight DESC'
  ).all(profileId);
  res.json({ interests });
});

app.get('/api/admin/tag-settings/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const ceiling  = db.getProfileBehaviorCeiling(profileId);
  const settings = db.getTagSettings(profileId);
  const list = Object.entries(settings).map(([tag, s]) => ({ tag, ...s }));
  res.json({ ceiling, settings: list });
});

app.post('/api/admin/tag-settings/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { tag, multiplier, hard_cap } = req.body;
  if (!tag) return res.status(400).json({ error: 'Missing tag' });
  db.upsertTagSetting(profileId, tag, multiplier ?? 1.0, hard_cap ?? null);
  res.json({ ok: true });
});

app.delete('/api/admin/tag-settings/:profileId/:tag', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  db.deleteTagSetting(profileId, req.params.tag);
  res.json({ ok: true });
});

app.post('/api/admin/behavior-ceiling/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { ceiling } = req.body;
  if (ceiling === undefined || isNaN(ceiling)) return res.status(400).json({ error: 'Invalid ceiling' });
  db.setProfileBehaviorCeiling(profileId, parseFloat(ceiling));
  res.json({ ok: true });
});

// ── Insights & Feed Preview ──────────────────────────────────────────────────

app.get('/api/admin/insights/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const days = parseInt(req.query.days) || 30;
  const tzOffset = req.query.tz_offset != null ? parseInt(req.query.tz_offset) : 0;
  const analytics = db.getInsightsAnalytics(profileId, days, { tzOffset });
  res.json(analytics);
});

app.post('/api/admin/feed-preview/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { overrides = {}, ceiling } = req.body;
  const videos = db.getFeedPreview(profileId, overrides, ceiling ?? null);
  res.json({ videos });
});

// ── Channel Discovery ────────────────────────────────────────────────────────

app.post('/api/admin/discover/channels', requireAdmin, async (req, res) => {
  const profileId = parseInt(req.body.profile_id);
  if (!profileId) return res.status(400).json({ error: 'Missing profile_id' });

  const raw = db.getDb();

  // Top 5 behavior interest tags by effective weight (applies ceiling/multiplier/cap)
  const tags = db.getEffectiveInterests(profileId)
    .filter(r => r.source === 'behavior' && r.effective_weight > 0)
    .slice(0, 5)
    .map(r => r.tag);

  // Top 5 whitelisted channel names as search queries
  const channelNames = raw.prepare(`
    SELECT channel_name FROM channels
    WHERE profile_id = ? AND whitelisted = 1 AND channel_name IS NOT NULL
    ORDER BY RANDOM() LIMIT 5
  `).all(profileId).map(r => r.channel_name);

  const queries = [...tags, ...channelNames].filter(Boolean).slice(0, 10);
  if (queries.length === 0) return res.json({ candidates: [] });

  // Channel IDs already known across all profiles — avoid surfacing channels
  // the parent has already curated anywhere in the system
  const existingIds = new Set(
    raw.prepare('SELECT DISTINCT channel_id FROM channels')
       .all().map(r => r.channel_id)
  );

  // Run searches sequentially to stay within quota
  const allResults = [];
  for (const q of queries) {
    const results = await youtube.discoverChannels(q);
    allResults.push(...results);
    await new Promise(r => setTimeout(r, 200));
  }

  // Deduplicate by channel_id, remove already-known channels
  const seen = new Set();
  const candidates = allResults.filter(c => {
    if (!c.channel_id || seen.has(c.channel_id) || existingIds.has(c.channel_id)) return false;
    seen.add(c.channel_id);
    return true;
  });

  // Enrich with subscriber counts via channels.list
  if (candidates.length > 0) {
    const enriched = await youtube.enrichChannels(candidates.map(c => c.channel_id));
    const enrichMap = {};
    for (const e of enriched) enrichMap[e.channel_id] = e;
    for (const c of candidates) {
      const e = enrichMap[c.channel_id];
      if (e) {
        c.subscriber_count = e.subscriber_count || null;
        c.description      = c.description || e.description || null;
      }
    }
  }

  // Sort by subscriber count descending, return top 20
  candidates.sort((a, b) => (b.subscriber_count || 0) - (a.subscriber_count || 0));
  res.json({ candidates: candidates.slice(0, 20) });
});

app.post('/api/admin/discover/channels/approve', requireAdmin, async (req, res) => {
  const { profile_id, channel_id, channel_name, thumbnail_url } = req.body;
  if (!profile_id || !channel_id) return res.status(400).json({ error: 'Missing profile_id or channel_id' });

  db.upsertChannel({
    channel_id,
    profile_id:    parseInt(profile_id),
    channel_name:  channel_name || '',
    thumbnail_url: thumbnail_url || null,
    whitelisted:   1,
  });

  // Fire-and-forget backfill — runs in background, does not block response
  backfillChannel(
    { channel_id, channel_name: channel_name || '', thumbnail_url: thumbnail_url || null },
    parseInt(profile_id)
  ).catch(err => console.error('[Discover] backfill failed:', err.message));

  res.json({ ok: true });
});

// ── Admin API Routes (protected) ─────────────────────────────────────────────

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  res.json(db.getStats());
});

app.get('/api/admin/library', requireAdmin, (req, res) => {
  const status          = ['approved', 'rejected'].includes(req.query.status) ? req.query.status : 'all';
  const page            = Math.max(0, parseInt(req.query.page)  || 0);
  const limit           = Math.min(50, Math.max(1, parseInt(req.query.limit) || 25));
  const search          = (req.query.search || '').trim();
  const profileId       = req.query.profile_id ? parseInt(req.query.profile_id, 10) : null;
  const rejectionFilter = ['all','shorts','live','keyword','llm','manual'].includes(req.query.rejection_filter)
    ? req.query.rejection_filter : 'all';
  res.json(db.getVideoLibrary({ status, page, limit, search, profileId, rejectionFilter }));
});

app.get('/api/admin/filter-log', requireAdmin, (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const videos = db.getRejectedVideos(limit);
  res.json({ videos });
});

app.get('/api/admin/rules', requireAdmin, (req, res) => {
  const rules = db.getFilterRules();
  res.json({ rules });
});

app.post('/api/admin/rules', requireAdmin, (req, res) => {
  const { rule_type, scope, profile_id, threshold } = req.body;
  let value = typeof req.body.value === 'string' ? req.body.value.trim() : req.body.value;
  if (!rule_type || !value) return res.status(400).json({ error: 'rule_type and value required' });
  if (rule_type === 'transcript_count') {
    value = value.toLowerCase();
    if (!/^[a-z']+$/.test(value)) return res.status(400).json({ error: 'word must be letters only' });
    const n = parseInt(threshold, 10);
    if (threshold != null && threshold !== '' && !(n >= 1)) return res.status(400).json({ error: 'threshold must be 1 or more' });
  }

  const rule = db.addFilterRule({ rule_type, value, scope: scope || 'all', profile_id: profile_id || null, threshold });
  res.json({ rule });
});

app.delete('/api/admin/rules/:id', requireAdmin, (req, res) => {
  db.deleteFilterRule(parseInt(req.params.id));
  res.json({ ok: true });
});

// Admin approve/reject. With profile_id: that child only (a parent override the
// play gate honors; global status untouched). Without: the global status as
// before, plus a parent override for every child so the per-child gate agrees.
app.post('/api/admin/override/:videoId', requireAdmin, adminOverrideHandler({ db }));

app.get('/api/admin/parent-overrides', requireAdmin, (req, res) => {
  res.json({ overrides: reviewGate.listParentOverrides(db, Math.min(parseInt(req.query.limit) || 100, 500)) });
});

app.post('/api/admin/refresh', requireAdmin, async (req, res) => {
  res.json({ message: 'Refresh job started in background' });
  // Run in background after responding
  setImmediate(() => {
    cron.runNightlyJob().catch(err => console.error('Manual refresh error:', err));
  });
});

app.post('/api/admin/jobs/:name/dry-run', requireAdmin, (req, res) => {
  const fn = DRY_RUN_FNS[req.params.name];
  if (!fn) return res.status(404).json({ error: 'Unknown job' });
  try {
    res.json(fn());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/jobs/:name/stream', requireAdmin, (req, res) => {
  const script = SCRIPT_MAP[req.params.name];
  if (!script) return res.status(404).json({ error: 'Unknown job' });

  if (activeJobStream) {
    return res.status(409).json({ error: 'A job is already running' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const scriptPath = path.join(__dirname, '..', 'scripts', script[0]);
  const args       = script.slice(1);
  const child      = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env },
    cwd: path.join(__dirname, '..'),
  });

  activeJobStream = child;

  const sendLine = (line) => res.write(`data: ${line}\n\n`);

  child.stdout.on('data', chunk =>
    chunk.toString().split('\n').filter(Boolean).forEach(sendLine)
  );
  child.stderr.on('data', chunk =>
    chunk.toString().split('\n').filter(Boolean).forEach(sendLine)
  );

  child.on('close', code => {
    res.write(`event: done\ndata: ${JSON.stringify({ exitCode: code })}\n\n`);
    res.end();
    activeJobStream = null;
  });

  req.on('close', () => {
    if (activeJobStream === child) {
      child.kill();
      activeJobStream = null;
    }
  });
});

app.get('/api/admin/channels/all', requireAdmin, (req, res) => {
  const channels = db.getAllChannels();
  res.json({ channels });
});

app.get('/api/admin/channels/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const channels = db.getChannelsForProfile(profileId);
  // Attach any pending rec to each channel so the UI can show chips
  const recRows = db.getAllChannelRecommendations(profileId);
  const recMap = Object.fromEntries(recRows.map(r => [r.channel_id, r]));
  const channelsWithRecs = channels.map(ch => ({
    ...ch,
    rec: recMap[ch.channel_id] || null
  }));
  res.json({ channels: channelsWithRecs });
});

// Fetch description, subscriber count, @handle for all channels in a profile
app.post('/api/admin/channels/enrich/:profileId', requireAdmin, async (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const channels = db.getChannelsForProfile(profileId);
  if (channels.length === 0) return res.json({ ok: true, enriched: 0 });

  try {
    const channelIds = channels.map(c => c.channel_id);
    const enriched = await youtube.enrichChannels(channelIds);
    for (const data of enriched) {
      db.updateChannelEnrichment(data.channel_id, data);
    }
    res.json({ ok: true, enriched: enriched.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/channels/:channelId', requireAdmin, (req, res) => {
  const { channelId } = req.params;
  const { whitelisted, profileId } = req.body;
  db.updateChannelWhitelist(channelId, parseInt(profileId), whitelisted);
  res.json({ ok: true });
});

// Add a channel by YouTube URL or @handle
app.post('/api/admin/channels/add', requireAdmin, async (req, res) => {
  const { url, profileId } = req.body;
  if (!url) return res.status(400).json({ error: 'url required' });

  try {
    const channel = await youtube.resolveChannelByUrl(url.trim());
    const profiles = profileId ? [{ id: parseInt(profileId) }] : db.getProfiles();
    for (const profile of profiles) {
      db.upsertChannel({ ...channel, profile_id: profile.id, whitelisted: 1 });
    }
    res.json({ ok: true, channel });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Channel import sessions (token-based, no cookie needed for cross-origin snippet) ---
const importJobs = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of importJobs) { if (v.expires < now) importJobs.delete(k); }
}, 5 * 60 * 1000).unref();

// Create an import session — returns a one-time token embedded in the snippet
app.post('/api/admin/channels/start-import', requireAdmin, (req, res) => {
  const token = crypto.randomBytes(20).toString('hex');
  const profileId = req.body.profileId ? parseInt(req.body.profileId) : null;
  importJobs.set(token, { status: 'pending', profileId, expires: Date.now() + 15 * 60 * 1000 });
  res.json({ token });
});

// Admin polls this to see when the snippet has delivered its data
app.get('/api/admin/channels/import-status/:token', requireAdmin, (req, res) => {
  const job = importJobs.get(req.params.token);
  if (!job) return res.json({ status: 'not_found' });
  res.json({ status: job.status, result: job.result || null });
});

// Snippet POSTs here directly from YouTube — no cookie, token auth only
// Supports both application/json and text/plain (for no-cors mode)
app.post('/api/admin/channels/receive-import', async (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
  }
  const { token, channels } = body || {};
  console.log(`[Import] receive-import called: token=${token?.slice(0,8)}... channels=${channels?.length ?? 'none'}`);

  const job = importJobs.get(token);

  if (!job || Date.now() > job.expires) {
    console.log(`[Import] Token not found or expired. Known tokens: ${[...importJobs.keys()].map(k => k.slice(0,8)).join(', ') || 'none'}`);
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (job.status !== 'pending') {
    console.log(`[Import] Job already in status: ${job.status}`);
    return res.status(400).json({ error: 'Already received' });
  }

  job.status = 'processing';
  res.json({ ok: true, received: channels?.length || 0 });

  // Process in background
  setImmediate(async () => {
    const profiles = job.profileId ? [{ id: job.profileId }] : db.getProfiles();
    const result = { imported: 0, failed: 0 };

    for (const ch of (channels || [])) {
      try {
        let resolved;
        if (ch.channel_id?.startsWith('UC')) {
          resolved = { channel_id: ch.channel_id, channel_name: ch.channel_name, thumbnail_url: ch.thumbnail_url || null };
        } else if (ch.handle) {
          resolved = await youtube.resolveChannelByUrl(ch.handle);
          if (!resolved.thumbnail_url && ch.thumbnail_url) resolved.thumbnail_url = ch.thumbnail_url;
          await new Promise(r => setTimeout(r, 150));
        } else { result.failed++; continue; }

        for (const p of profiles) db.upsertChannel({ ...resolved, profile_id: p.id, whitelisted: 0 });
        result.imported++;
      } catch { result.failed++; }
    }

    Object.assign(job, { status: 'done', result, expires: Date.now() + 10 * 60 * 1000 });
    console.log(`[Import] Done: ${result.imported} imported, ${result.failed} failed`);
  });
});

// Admin: Disconnect Google account from a profile
app.post('/api/admin/profiles/:id/disconnect', requireAdmin, (req, res) => {
  db.updateProfileTokens(parseInt(req.params.id), null, null);
  res.json({ ok: true });
});

// Admin: every profile, kids and grown-ups (Profiles and Channels pages)
app.get('/api/admin/profiles', requireAdmin, (req, res) => {
  const profiles = db.getAllProfiles().map(p => ({
    id: p.id,
    name: p.name,
    kind: p.kind,
    google_connected: !!(p.google_refresh_token),
  }));
  res.json({ profiles });
});

// Admin: Create a new profile (kind 'kid' by default, or 'adult')
app.post('/api/admin/profiles', requireAdmin, (req, res) => {
  const { name } = req.body;
  const kind = req.body.kind || 'kid';
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!db.PROFILE_KINDS.includes(kind)) return res.status(400).json({ error: "kind must be 'kid' or 'adult'" });
  const profile = db.createProfile(name, kind);
  res.json({ profile });
});

// Manual trigger for weekly consolidation pass
app.post('/api/admin/consolidation/run', requireAdmin, async (req, res) => {
  try {
    await runWeeklyConsolidationPass();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual trigger for daily insights pass
app.post('/api/admin/insights/run', requireAdmin, async (req, res) => {
  try {
    await runDailyInsightsPass();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Child Profile Routes ──────────────────────────────────────────────────────

// Get child profile for a profile
app.get('/api/admin/child-profile/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const profile = db.getChildProfile(profileId);
  res.json({ profile: profile || null });
});

// Save child profile (manual edit by parent)
app.post('/api/admin/child-profile/:profileId', requireAdmin, async (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { markdown } = req.body;
  if (!markdown) return res.status(400).json({ error: 'markdown required' });

  db.saveChildProfile(profileId, markdown, 'parent');
  await childProfile.refreshParentInterests(profileId, markdown).catch(() => {});
  res.json({ ok: true });
});

// Save the parent's safety notes for a child. Stored apart from the profile
// markdown so the weekly consolidation rewrite can never remove them; every LLM
// review prompt includes them as hard rules. An empty string clears them.
app.post('/api/admin/child-profile/:profileId/safety-notes', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { safety_notes } = req.body || {};
  if (!Number.isInteger(profileId)) return res.status(400).json({ error: 'bad profileId' });
  if (typeof safety_notes !== 'string') return res.status(400).json({ error: 'safety_notes (string) required' });
  if (safety_notes.length > 4000) return res.status(400).json({ error: 'safety_notes too long (max 4000 chars)' });
  db.saveSafetyNotes(profileId, safety_notes);
  res.json({ ok: true, safety_notes: db.getSafetyNotes(profileId) });
});

// Channel variety limit per kid: max N videos from one channel in W hours, or
// off. Grown-ups are exempt and not listed. Includes what's locked right now.
app.get('/api/admin/channel-limits', requireAdmin, (req, res) => {
  const limits = db.getProfiles().map(p => {
    const s = channelCooldown.getSettings(db, p.id);
    const locked = [...channelCooldown.lockedChannels(db, p.id)].map(([channel_id, l]) => {
      const ch = db.getDb().prepare('SELECT channel_name FROM videos WHERE channel_id = ? LIMIT 1').get(channel_id);
      return { channel_id, channel_name: ch?.channel_name || channel_id, count: l.count, unlock_at: new Date(l.unlock_at).toISOString() };
    });
    const overrides = s ? channelCooldown.listOverrides(db, p.id) : [];
    return { profile_id: p.id, name: p.name, ...s, locked, overrides };
  });
  res.json({ limits, bounds: channelCooldown.LIMITS });
});

app.put('/api/admin/channel-limits/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { enabled, max_videos, window_hours } = req.body || {};
  try {
    const settings = channelCooldown.saveSettings(db, profileId, { enabled, max_videos, window_hours });
    res.json({ ok: true, settings });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Per-channel override of that kid's limit (own max_videos / window_hours, plus
// feed_cap for the feed and Up Next; blank = no feed limit, 0 = remove). Fields
// left out keep their value; a new row starts from the kid's own limit.
app.put('/api/admin/channel-limits/:profileId/overrides/:channelId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { max_videos, window_hours, feed_cap } = req.body || {};
  try {
    const override = channelCooldown.saveOverride(db, profileId, req.params.channelId, { max_videos, window_hours, feed_cap });
    res.json({ ok: true, override });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/channel-limits/:profileId/overrides/:channelId', requireAdmin, (req, res) => {
  const removed = channelCooldown.deleteOverride(db, parseInt(req.params.profileId), req.params.channelId);
  res.json({ ok: true, removed });
});

// Generate initial child profile from interview answers
app.post('/api/admin/child-profile/:profileId/generate', requireAdmin, async (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const { profileName, answers } = req.body;

  if (!profileName || !answers) {
    return res.status(400).json({ error: 'profileName and answers required' });
  }

  try {
    const markdown = await childProfile.generateChildProfile(profileName, answers);
    db.saveChildProfile(profileId, markdown, 'parent');
    await childProfile.refreshParentInterests(profileId, markdown).catch(() => {});
    res.json({ ok: true, markdown });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get recent insights for a profile
app.get('/api/admin/insights/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId);
  const days = parseInt(req.query.days) || 7;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const insights = db.getDb().prepare(`
    SELECT * FROM profile_insights
    WHERE profile_id = ? AND created_at > ?
    ORDER BY created_at DESC
    LIMIT 50
  `).all(profileId, cutoff);
  res.json({ insights });
});

// Channel recommendations
app.get('/api/admin/channel-recommendations/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const recs = db.getChannelRecommendations(profileId);
  res.json(recs);
});

app.post('/api/admin/channel-recommendations/:profileId/:channelId/apply', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const { channelId } = req.params;
  db.applyChannelRecommendation(channelId, profileId);
  res.json({ ok: true });
});

app.post('/api/admin/channel-recommendations/:profileId/bulk-apply', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const channelIds = Array.isArray(req.body.channelIds) ? req.body.channelIds : null;
  const count = db.bulkApplyChannelRecommendations(profileId, channelIds);
  res.json({ ok: true, count });
});

app.post('/api/admin/channel-recommendations/:profileId/:channelId/dismiss', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const { channelId } = req.params;
  db.dismissChannelRecommendation(channelId, profileId);
  res.json({ ok: true });
});

// ── Offline downloads ────────────────────────────────────────────────
// Parent triggers a stash build (fire-and-forget; poll status for progress)
app.post('/api/admin/offline/build/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const { targetMinutes = 180, topicTags = [], perChannelCap = 4, quality = '360p' } = req.body || {};
  if (offlineBuild.getBuildState(profileId).building) {
    return res.status(409).json({ error: 'A build is already in progress' });
  }
  offlineBuild.buildStash(profileId, { targetMinutes, topicTags, perChannelCap, quality })
    .catch(err => console.error('[offline] build error:', err.message));
  res.json({ ok: true, building: true });
});

// Admin poll: progress of the current/last build
app.get('/api/admin/offline/status/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const stash = db.getOfflineStash(profileId);
  res.json({
    building: offlineBuild.getBuildState(profileId).building,
    total: stash.length,
    downloaded: stash.filter(s => s.status === 'downloaded').length,
    failed: stash.filter(s => s.status === 'failed').length,
    totalBytes: stash.reduce((n, s) => n + (s.file_size || 0), 0),
    items: stash,
  });
});

// iPad: what to pull (only downloaded items are servable)
app.get('/api/offline/manifest/:profileId', kidParam, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const items = db.getOfflineStash(profileId)
    .filter(s => s.status === 'downloaded' && s.video_status === 'approved')
    .map(s => ({
      video_id: s.video_id, title: s.title, channel_name: s.channel_name,
      thumbnail_url: s.thumbnail_url, duration_seconds: s.duration_seconds,
      file_size: s.file_size, reason: s.reason,
    }));
  res.json({ profileId, items });
});

// iPad: serve the MP4 bytes (Range-aware) so <video> + caching behave
app.get('/api/offline/media/:videoId', (req, res) => {
  const { videoId } = req.params;
  if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) return res.status(400).end();
  if (!db.isVideoOfflineApproved(videoId)) return res.status(404).end();
  const filePath = offlineBuild.offlineFilePath(videoId);
  if (!fs.existsSync(filePath)) return res.status(404).end();
  const { size } = fs.statSync(filePath);
  const parsed = offlineBuild.parseRange(req.headers.range, size);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  if (parsed) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${size}`);
    res.setHeader('Content-Length', parsed.end - parsed.start + 1);
    fs.createReadStream(filePath, { start: parsed.start, end: parsed.end }).pipe(res);
  } else {
    res.setHeader('Content-Length', size);
    fs.createReadStream(filePath).pipe(res);
  }
});

// Parent: wipe the stash (rows + files)
app.delete('/api/admin/offline/:profileId', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const paths = db.clearOfflineStash(profileId);
  offlineBuild.removeFiles(paths);
  res.json({ ok: true });
});

// ── Offline flags — "save for download" queue (kid UI flags, parent downloads) ──
// Flag a video for later offline download (kid UI; not admin-gated).
app.post('/api/offline/flag', kidBody, (req, res) => {
  const profileId = parseInt(req.body?.profile_id, 10);
  const videoId = req.body?.video_id;
  if (!profileId || !videoId) return res.status(400).json({ error: 'profile_id and video_id required' });
  if (!db.getVideoById(videoId)) return res.status(404).json({ error: 'Unknown video' });
  db.addOfflineFlag(profileId, videoId);
  res.json({ ok: true });
});

app.delete('/api/offline/flag/:profileId/:videoId', kidParam, (req, res) => {
  db.removeOfflineFlag(parseInt(req.params.profileId, 10), req.params.videoId);
  res.json({ ok: true });
});

// Kid UI: which videos this profile has flagged (for the toggle state).
app.get('/api/offline/flags/:profileId', kidParam, (req, res) => {
  res.json({ flaggedIds: db.getOfflineFlagVideoIds(parseInt(req.params.profileId, 10)) });
});

// Admin: detailed flagged list.
app.get('/api/admin/offline/flags/:profileId', requireAdmin, (req, res) => {
  res.json({ items: db.getOfflineFlags(parseInt(req.params.profileId, 10)) });
});

// Admin: download the flagged videos as extras appended to the stash (fire-and-forget).
app.post('/api/admin/offline/flags/:profileId/download', requireAdmin, (req, res) => {
  const profileId = parseInt(req.params.profileId, 10);
  const { quality = '360p' } = req.body || {};
  if (offlineBuild.getBuildState(profileId).building) {
    return res.status(409).json({ error: 'A download is already in progress' });
  }
  offlineBuild.downloadFlagged(profileId, { quality })
    .catch(err => console.error('[offline] flagged download error:', err.message));
  res.json({ ok: true, building: true });
});

// ── Start server ──────────────────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KidsTube backend running on port ${PORT}`);
  });
}

module.exports = app;
