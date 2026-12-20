const path = require('path');
const fs = require('fs');
const db = require('./db');
const { selectOfflineVideos } = require('./offlineSelect');
const { downloadVideo } = require('./ytdlp');

const OFFLINE_DIR = path.join(process.env.DOWNLOAD_DIR || path.join(process.cwd(), 'downloads'), 'offline');
const building = new Set();

// Quality presets → yt-dlp format ladders. CRITICAL: force H.264 (avc1) video +
// AAC (mp4a) audio. yt-dlp's default "best" picks AV1, which iOS Safari (most
// iPads lack AV1 hardware decode) cannot play → MEDIA_ERR_SRC_NOT_SUPPORTED.
// itag 18 is always-available H.264+AAC muxed 360p and is every ladder's final
// fallback, so a video missing the requested avc1 rendition still downloads.
const AVC = '[vcodec^=avc1][ext=mp4]';
const AAC = '[acodec^=mp4a][ext=m4a]';
const QUALITY_FORMATS = {
  '360p': `18/bestvideo[height<=480]${AVC}+bestaudio${AAC}`,
  '480p': `bestvideo[height<=480]${AVC}+bestaudio${AAC}/18`,
  '720p': `bestvideo[height<=720]${AVC}+bestaudio${AAC}/bestvideo[height<=480]${AVC}+bestaudio${AAC}/18`,
};

function formatForQuality(quality) {
  return QUALITY_FORMATS[quality] || QUALITY_FORMATS['360p'];
}

// Download a specific set of stash video ids sequentially, flipping each row's
// status and catching per-video failures so one bad video can't abort the rest.
async function downloadIds(profileId, ids, format) {
  for (const videoId of ids) {
    try {
      db.updateOfflineStashItem(profileId, videoId, { status: 'downloading' });
      const { filePath, fileSize } = await downloadVideo(videoId, OFFLINE_DIR, { format });
      db.updateOfflineStashItem(profileId, videoId, { status: 'downloaded', file_path: filePath, file_size: fileSize });
    } catch (err) {
      console.error(`[offline] download failed ${videoId}:`, err.message);
      db.updateOfflineStashItem(profileId, videoId, { status: 'failed' });
    }
  }
}

async function downloadAll(profileId, format) {
  await downloadIds(profileId, db.getOfflineStashVideoIds(profileId), format);
}

// Append the profile's flagged videos to the stash (as extras) and download just
// those. Videos already present as a downloaded stash row are skipped. Returns
// how many fresh flagged videos were queued for download.
async function downloadFlagged(profileId, opts = {}) {
  if (building.has(profileId)) throw new Error('build already in progress');
  building.add(profileId);
  try {
    const existing = new Map(db.getOfflineStash(profileId).map(s => [s.video_id, s.status]));
    const toDownload = [];
    for (const videoId of db.getOfflineFlagVideoIds(profileId)) {
      if (existing.get(videoId) === 'downloaded') continue; // already on the device
      const meta = db.getVideoById(videoId);
      db.appendOfflineStashItem(profileId, { video_id: videoId, reason: 'flagged', duration_seconds: meta ? meta.duration_seconds : 0 });
      toDownload.push(videoId);
    }
    await downloadIds(profileId, toDownload, formatForQuality(opts.quality));
    return { queued: toDownload.length };
  } finally {
    building.delete(profileId);
  }
}

async function buildStash(profileId, opts = {}) {
  if (building.has(profileId)) throw new Error('build already in progress');
  building.add(profileId);
  try {
    const picks = selectOfflineVideos(profileId, opts);
    db.replaceOfflineStash(profileId, picks.map((p, i) => ({
      video_id: p.video_id, reason: p.reason, position: i, duration_seconds: p.duration_seconds,
    })));
    await downloadAll(profileId, formatForQuality(opts.quality));
    return { selected: picks.length };
  } finally {
    building.delete(profileId);
  }
}

function getBuildState(profileId) {
  return { building: building.has(profileId) };
}

function offlineFilePath(videoId) {
  return path.join(OFFLINE_DIR, `${videoId}.mp4`);
}

function removeFiles(paths) {
  for (const p of paths) { try { fs.existsSync(p) && fs.unlinkSync(p); } catch { /* ignore */ } }
}

// Parses an HTTP Range header into inclusive byte offsets against a file of `size` bytes.
// Returns null when the header is absent, malformed, or unsatisfiable — callers should
// fall back to serving the full file in that case.
function parseRange(rangeHeader, size) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice('bytes='.length);
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) return null;
  const [, startStr, endStr] = m;
  if (startStr === '' && endStr === '') return null;

  let start, end;
  if (startStr === '') {
    // Suffix range: bytes=-N -> last N bytes
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = parseInt(startStr, 10);
    end = endStr === '' ? size - 1 : parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    end = Math.min(end, size - 1);
  }

  if (start > end || start >= size) return null;
  return { start, end };
}

module.exports = { buildStash, downloadFlagged, getBuildState, offlineFilePath, removeFiles, parseRange, formatForQuality, QUALITY_FORMATS, OFFLINE_DIR };
