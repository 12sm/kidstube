// frontend/src/lib/watchQueue.js
// Records watch progress; when offline, queues to localStorage and flushes on reconnect.
const KEY = 'kt-watch-queue';

function load() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } }
function save(q) { localStorage.setItem(KEY, JSON.stringify(q)); }

async function post(entry) {
  const res = await fetch('/api/watch-history', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  });
  if (!res.ok) throw new Error('watch-history failed');
}

export async function recordWatch(profileId, videoId, progress, duration) {
  const entry = { profile_id: profileId, video_id: videoId, progress_seconds: Math.floor(progress || 0), duration_seconds: Math.floor(duration || 0) };
  try {
    await post(entry);
  } catch {
    const q = load().filter(e => !(e.profile_id === profileId && e.video_id === videoId));
    q.push(entry); save(q);
  }
}

export async function flushWatchQueue() {
  const q = load();
  if (!q.length) return;
  const remaining = [];
  for (const entry of q) {
    try { await post(entry); } catch { remaining.push(entry); }
  }
  save(remaining);
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { flushWatchQueue().catch(() => {}); });
}
