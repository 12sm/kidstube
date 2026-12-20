'use strict';

// Parent override from the kid's "let's try this one instead" screen.
//
// A small "Parent" button asks for the parent passcode (ADMIN_PASSWORD). Both
// routes check the passcode server-side, every time, behind a lockout: after
// MAX_FAILS wrong tries the device is locked out for LOCK_MS. The reason is on
// the kid's blocked screen already (/api/playable); the passcode gates the
// preview (short parent session) and the Allow.

const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const reviewGate = require('./reviewGate');
const channelCooldown = require('./channelCooldown');

const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
// Parent session after a correct passcode: short-lived, scoped to one video
// and one child, httpOnly cookie limited to /api/parent. Only used for preview.
const SESSION_COOKIE = 'parent_session';
const SESSION_MS = 5 * 60 * 1000;
const sessionSecret = () => `${process.env.JWT_SECRET || 'fallback_secret'}:parent-preview`;

function createLimiter({ maxFails = MAX_FAILS, lockMs = LOCK_MS, windowMs = WINDOW_MS, now = Date.now } = {}) {
  const state = new Map();
  return {
    // ms left on a lockout, or 0
    lockedFor(key) {
      const s = state.get(key);
      if (!s || !s.lockedUntil) return 0;
      const left = s.lockedUntil - now();
      if (left > 0) return left;
      state.delete(key);
      return 0;
    },
    // Record a wrong passcode; returns tries left before lockout (0 = now locked).
    fail(key) {
      const t = now();
      let s = state.get(key);
      if (!s || t - s.first > windowMs) s = { first: t, count: 0, lockedUntil: 0 };
      s.count++;
      if (s.count >= maxFails) s.lockedUntil = t + lockMs;
      state.set(key, s);
      return Math.max(0, maxFails - s.count);
    },
    succeed(key) { state.delete(key); },
  };
}

function passcodeMatches(given, expected) {
  if (!expected || typeof given !== 'string' || given.length === 0) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {object} deps
 * @param {object} deps.db              db module
 * @param {() => string} [deps.getPasscode]
 * @param {object} [deps.limiter]       createLimiter() instance
 */
// Who is guessing: nginx sets X-Real-IP to the real client address (it
// overwrites any client-sent value, and the backend port is only bound to
// 127.0.0.1), so lockouts are per device. A global cap backs it up so rotating
// a forged header can't buy unlimited guesses.
const GLOBAL_MAX_FAILS = 20;
function clientKey(req) {
  return req.get('x-real-ip') || req.ip || 'unknown';
}

function parentOverrideRouter({
  db,
  getPasscode = () => process.env.ADMIN_PASSWORD,
  limiter = createLimiter(),
  globalLimiter = createLimiter({ maxFails: GLOBAL_MAX_FAILS }),
}) {
  const router = express.Router();
  const cookieOpts = {
    httpOnly: true, sameSite: 'strict', path: '/api/parent',
    secure: process.env.NODE_ENV === 'production',
  };

  function readSession(req, videoId, profileId) {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) return null;
    try {
      const s = jwt.verify(token, sessionSecret());
      return s.parent === true && s.v === videoId && s.p === profileId ? s : null;
    } catch { return null; }
  }

  // Validates input and the passcode. On success returns { video, profile };
  // otherwise sends the error response and returns null.
  function authorize(req, res) {
    const key = clientKey(req);
    const locked = Math.max(limiter.lockedFor(key), globalLimiter.lockedFor('global'));
    if (locked) {
      res.status(429).json({ error: 'Too many tries. Please wait a few minutes.', retry_after_seconds: Math.ceil(locked / 1000) });
      return null;
    }
    const { videoId } = req.params;
    const profileId = parseInt(req.body?.profile_id, 10);
    const passcode = req.body?.passcode;
    if (!profileId || typeof passcode !== 'string' || !passcode) {
      res.status(400).json({ error: 'profile_id and passcode are required' });
      return null;
    }
    const expected = getPasscode();
    if (!expected) {
      res.status(503).json({ error: 'Parent passcode is not set up' });
      return null;
    }
    if (!passcodeMatches(passcode, expected)) {
      const left = Math.min(limiter.fail(key), globalLimiter.fail('global'));
      console.warn(`[ParentOverride] wrong passcode client=${key} video=${videoId} profile=${profileId} (${left} tries left)`);
      if (left === 0) {
        res.status(429).json({ error: 'Too many tries. Please wait a few minutes.', retry_after_seconds: Math.ceil(Math.max(limiter.lockedFor(key), globalLimiter.lockedFor('global')) / 1000) });
      } else {
        res.status(401).json({ error: 'Wrong passcode', tries_left: left });
      }
      return null;
    }
    limiter.succeed(key);
    globalLimiter.succeed('global');

    const profile = db.getProfile(profileId);
    const video = db.getVideoById(videoId);
    if (!profile || !video) {
      res.status(404).json({ error: !profile ? 'Profile not found' : 'Video not found' });
      return null;
    }
    return { video, profile };
  }

  // Passcode → why this video is blocked for this child, plus a short parent
  // session (cookie) that unlocks the preview.
  router.post('/unlock/:videoId', (req, res) => {
    const ok = authorize(req, res);
    if (!ok) return;
    const token = jwt.sign({ parent: true, v: ok.video.video_id, p: ok.profile.id }, sessionSecret(), { expiresIn: Math.floor(SESSION_MS / 1000) });
    res.cookie(SESSION_COOKIE, token, { ...cookieOpts, maxAge: SESSION_MS });
    // On a variety-limit cooldown: say so (with the numbers), so the panel
    // offers "play once" instead of a permanent allow.
    const cool = channelCooldown.videoStatus(db, ok.profile.id, ok.video.video_id);
    res.json({
      ok: true,
      kid_name: ok.profile.name,
      video_title: ok.video.title,
      reason: cool
        ? `${ok.profile.name} has watched ${cool.count} videos from ${cool.channel_name || 'this channel'} in the last ${cool.window_hours} hours (limit ${cool.max_videos}).`
        : reviewGate.describeBlock(db, ok.video.video_id, ok.profile.id),
      cooldown: cool ? { ...cool, unlock_at: new Date(cool.unlock_at).toISOString() } : null,
    });
  });

  // Parent session → how to preview the blocked video. The kid-facing API never
  // hands out a player URL for a blocked video; this is the only way to get one.
  // The preview plays in the parent panel, not the kid player, so it writes no
  // watch history and no interest scoring.
  router.get('/preview/:videoId', (req, res) => {
    const profileId = parseInt(req.query.profile_id, 10);
    const { videoId } = req.params;
    if (!readSession(req, videoId, profileId)) return res.status(401).json({ error: 'Parent session expired' });
    if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
    res.set('Cache-Control', 'no-store');
    res.json({
      embed_url: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1&rel=0&modestbranding=1&iv_load_policy=3`,
    });
  });

  // End the parent session (panel closed / screen left).
  router.post('/lock', (req, res) => {
    res.clearCookie(SESSION_COOKIE, cookieOpts);
    res.json({ ok: true });
  });

  // Passcode → play this cooldown-locked video once for this child. The next
  // play-gate check lets it through; the limit itself is unchanged.
  router.post('/play-once/:videoId', (req, res) => {
    const ok = authorize(req, res);
    if (!ok) return;
    channelCooldown.grantPass(ok.profile.id, ok.video.video_id);
    console.log(`[ParentOverride] play-once video=${ok.video.video_id} profile=${ok.profile.id} ip=${clientKey(req)}`);
    res.clearCookie(SESSION_COOKIE, cookieOpts);
    res.json({ ok: true, playable: true });
  });

  // Passcode → allow this video for this child only.
  router.post('/override/:videoId', (req, res) => {
    const ok = authorize(req, res);
    if (!ok) return;
    reviewGate.setParentOverride(db, {
      videoId: ok.video.video_id,
      profileId: ok.profile.id,
      verdict: 'approved',
      source: 'kid_screen',
      ip: clientKey(req),
      userAgent: (req.get('user-agent') || '').slice(0, 300) || null,
    });
    res.clearCookie(SESSION_COOKIE, cookieOpts);
    res.json({ ok: true, playable: true });
  });

  return router;
}

/**
 * Admin approve/reject (behind requireAdmin). With profile_id: that child only,
 * as a parent override the play gate honors; global status untouched. Without:
 * the global status as before, plus a parent override for every child so the
 * per-child play gate agrees with what the admin chose.
 */
function adminOverrideHandler({ db }) {
  return (req, res) => {
    const { videoId } = req.params;
    const { action } = req.body || {};
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ error: 'action must be approve or reject' });
    }
    if (!db.getVideoById(videoId)) return res.status(404).json({ error: 'Video not found' });
    const verdict = action === 'approve' ? 'approved' : 'rejected';
    const meta = { source: 'admin', ip: clientKey(req), userAgent: (req.get('user-agent') || '').slice(0, 300) || null };

    const raw = req.body.profile_id;
    if (raw !== undefined && raw !== null && raw !== '') {
      const profileId = parseInt(raw, 10);
      if (!profileId || !db.getProfile(profileId)) return res.status(404).json({ error: 'Profile not found' });
      reviewGate.setParentOverride(db, { videoId, profileId, verdict, ...meta });
      return res.json({ ok: true, scope: 'profile', profile_id: profileId });
    }

    db.updateVideoStatus(videoId, verdict, action === 'reject' ? 'Manual rejection' : null);
    for (const p of db.getProfiles()) {
      reviewGate.setParentOverride(db, { videoId, profileId: p.id, verdict, ...meta });
    }
    res.json({ ok: true, scope: 'all' });
  };
}

module.exports = { clientKey, GLOBAL_MAX_FAILS, parentOverrideRouter, adminOverrideHandler, createLimiter, passcodeMatches, MAX_FAILS, LOCK_MS, SESSION_MS, SESSION_COOKIE };
