// frontend/src/lib/offlineStore.js
// Stores downloaded MP4s in a dedicated Cache Storage bucket and plays them
// back as blob: URLs (the most reliable path for <video> seeking on iOS).
const CACHE = 'kt-offline-v1';
const keyFor = (videoId) => `/offline-media/${videoId}.mp4`;

// Same-origin URL a downloaded video is played from. The service worker
// (Workbox CacheFirst + rangeRequests on this path) serves it from `CACHE`
// with proper 206 byte-range responses — iOS Safari black-screens on blob: URLs.
export const offlineMediaUrl = (videoId) => keyFor(videoId);

export async function cacheVideoResponse(videoId, response) {
  const cache = await caches.open(CACHE);
  await cache.put(keyFor(videoId), response);
}

export async function hasVideo(videoId) {
  const cache = await caches.open(CACHE);
  return !!(await cache.match(keyFor(videoId)));
}

export async function getVideoBlobUrl(videoId) {
  const cache = await caches.open(CACHE);
  const res = await cache.match(keyFor(videoId));
  if (!res) return null;
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function cachedVideoIds() {
  const cache = await caches.open(CACHE);
  const reqs = await cache.keys();
  return reqs
    .map(r => new URL(r.url).pathname.match(/\/offline-media\/([^/]+)\.mp4$/)?.[1])
    .filter(Boolean);
}

export async function deleteAllVideos() {
  await caches.delete(CACHE);
}

export async function estimateUsage() {
  if (navigator.storage?.estimate) return navigator.storage.estimate();
  return { usage: 0, quota: 0 };
}

export async function requestPersistent() {
  if (navigator.storage?.persist) { try { return await navigator.storage.persist(); } catch { return false; } }
  return false;
}
