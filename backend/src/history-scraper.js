'use strict';

/**
 * Playwright-based YouTube watch history scraper.
 *
 * Reads a saved browser session from ./data/sessions/profile_<id>.json,
 * navigates to youtube.com/feed/history, and extracts recently watched
 * video IDs.
 *
 * Session files are created by backend/scripts/setup-session.js (run once
 * on the host). They persist across Docker rebuilds via the data volume.
 *
 * Google signs out a login copied into another browser, so a kid can instead
 * stay signed in to a real Chrome on hearth: scripts/hearth-history.py reads
 * the history page there nightly and writes data/sessions/history_<id>.json.
 * When that file exists it's used instead of the saved session.
 */

const path = require('path');
const fs = require('fs');

// In Docker the backend is /app with data at /app/data (../data); on the host it's backend/src
// with data at the repo root (../../data).
const DATA_DIR = process.env.DATA_DIR ||
  [path.resolve(__dirname, '../data'), path.resolve(__dirname, '../../data')].find(d => fs.existsSync(path.join(d, 'sessions'))) ||
  path.resolve(__dirname, '../../data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const HISTORY_URL = 'https://www.youtube.com/feed/history';

// Candidate paths for system-installed Chromium (Alpine apk installs to one of these)
const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
];

function findChromium() {
  for (const p of CHROMIUM_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function sessionPath(profileId) {
  return path.join(SESSIONS_DIR, `profile_${profileId}.json`);
}

// Whether a saved login exists, and when it was saved (a fresh login is newer
// than the last nightly check).
function sessionInfo(profileId) {
  try {
    const st = fs.statSync(fs.existsSync(hostHistoryPath(profileId)) ? hostHistoryPath(profileId) : sessionPath(profileId));
    return { exists: true, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, mtimeMs: null };
  }
}

// What the history page said about the saved login. A bounce to Google's
// sign-in page, or a history page with no entries, means it expired.
function classifyHistoryPage({ url = '', videoIds = [] } = {}) {
  if (/(^|\/\/)accounts\.google\.com/.test(url)) return { state: 'expired', error: 'Redirected to the Google sign-in page' };
  if (!videoIds.length) return { state: 'expired', error: 'The history page showed no entries (logged out?)' };
  return { state: 'ok', error: null };
}

function hostHistoryPath(profileId) {
  return path.join(SESSIONS_DIR, `history_${profileId}.json`);
}

// hearth-history.py runs nightly before the job; older than this means it stopped running.
const HOST_FRESH_MS = 30 * 3600 * 1000;

// What hearth's Chrome saw on the history page, or null when that isn't set up for this kid.
function readHostHistory(profileId, maxVideos = 100, now = Date.now()) {
  let h;
  try {
    h = JSON.parse(fs.readFileSync(hostHistoryPath(profileId), 'utf8'));
  } catch {
    return null;
  }
  if (!h.at || now - Date.parse(h.at) > HOST_FRESH_MS) {
    return { state: null, videoIds: [], error: `hearth's Chrome hasn't read the history since ${h.at || 'it was set up'}` };
  }
  if (h.signedOut) return { state: 'expired', videoIds: [], error: "Signed out of YouTube in hearth's Chrome" };
  if (h.error) return { state: null, videoIds: [], error: h.error };
  const videoIds = (h.videoIds || []).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, maxVideos);
  return { videoIds, ...classifyHistoryPage({ url: HISTORY_URL, videoIds }) };
}

/**
 * Read the YouTube watch history page for a given profile.
 *
 * @param {number} profileId - profile ID (matches session filename)
 * @param {number} maxVideos  - max number of video IDs to return (default 100)
 * @returns {Promise<{state: 'ok'|'expired'|'no_session'|null, videoIds: string[], error: string|null}>}
 *   state null = couldn't tell (no Chromium); a page that fails to load throws.
 */
async function readWatchHistory(profileId, maxVideos = 100) {
  const host = readHostHistory(profileId, maxVideos);
  if (host) {
    console.log(`[History] Profile ${profileId} from hearth's Chrome: ${host.error || `${host.videoIds.length} videos`}`);
    return host;
  }
  const sessionFile = sessionPath(profileId);

  if (!fs.existsSync(sessionFile)) {
    console.log(`[History] No session file at ${sessionFile} — run setup-session.js first`);
    return { state: 'no_session', videoIds: [], error: null };
  }

  const executablePath = findChromium();
  if (!executablePath) {
    console.warn('[History] No system Chromium found. Install via apk add chromium, or set CHROMIUM_PATH.');
    return { state: null, videoIds: [], error: 'No system Chromium found' };
  }

  const { chromium } = require('playwright');

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  });

  try {
    const storageState = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    const context = await browser.newContext({
      storageState,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();

    console.log(`[History] Navigating to ${HISTORY_URL} for profile ${profileId}`);
    await page.goto(HISTORY_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (/accounts\.google\.com/.test(page.url())) {
      console.warn(`[History] Profile ${profileId}: redirected to Google sign-in — session expired`);
      return { videoIds: [], ...classifyHistoryPage({ url: page.url() }) };
    }

    // Wait for at least one video entry to appear
    // YouTube's history page (2026) no longer has a#thumbnail; any watch link in the page content
    // is a history entry. Read it through locators: the page's Trusted Types block string evaluation.
    const ITEM = '#contents a[href*="watch?v="]';
    await page.waitForSelector(ITEM, { timeout: 20000 }).catch(() => {
      console.warn('[History] Timed out waiting for history items — session may have expired');
    });

    // Scroll to load more history entries
    const scrollPasses = Math.ceil(maxVideos / 20); // ~20 items per screen
    for (let i = 0; i < scrollPasses; i++) {
      await page.mouse.wheel(0, 2000);
      await page.waitForTimeout(600);
    }

    // Extract video IDs from thumbnail anchor hrefs
    const hrefs = await page.locator(ITEM).evaluateAll(as => as.map(a => a.getAttribute('href') || ''));
    const videoIds = hrefs.map(h => {
      const m = h.match(/[?&]v=([A-Za-z0-9_-]{11})/);
      return m ? m[1] : null;
    }).filter(Boolean);

    // Deduplicate while preserving order (most recent first)
    const seen = new Set();
    const unique = [];
    for (const id of videoIds) {
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
        if (unique.length >= maxVideos) break;
      }
    }

    console.log(`[History] Found ${unique.length} recent video IDs for profile ${profileId}`);
    return { videoIds: unique, ...classifyHistoryPage({ url: page.url(), videoIds: unique }) };
  } finally {
    await browser.close();
  }
}

// Just the video IDs (older callers).
async function scrapeWatchHistory(profileId, maxVideos = 100) {
  return (await readWatchHistory(profileId, maxVideos)).videoIds;
}

module.exports = { scrapeWatchHistory, readWatchHistory, readHostHistory, hostHistoryPath, classifyHistoryPage, sessionInfo, sessionPath };
