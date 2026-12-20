// frontend/src/contexts/DownloadsContext.jsx
import React, { createContext, useContext, useCallback, useEffect, useRef, useState } from 'react';
import {
  cacheVideoResponse, hasVideo, getVideoBlobUrl, cachedVideoIds,
  deleteAllVideos, estimateUsage, requestPersistent,
} from '../lib/offlineStore.js';

const Ctx = createContext(null);

export function DownloadsProvider({ profileId, children }) {
  const [manifest, setManifest] = useState({ items: [] });
  const [downloadedIds, setDownloadedIds] = useState([]);
  const [storage, setStorage] = useState({ usage: 0, quota: 0 });
  const [online, setOnline] = useState(navigator.onLine);
  const [flaggedIds, setFlaggedIds] = useState([]);
  const didFetch = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setDownloadedIds(await cachedVideoIds());
      setStorage(await estimateUsage());
      if (!profileId) return;
      try {
        const res = await fetch(`/api/offline/manifest/${profileId}`);
        if (res.ok) {
          setManifest(await res.json());
          didFetch.current = true;
        }
      } catch { /* offline: keep last manifest (persisted below) */ }
    } catch (err) {
      console.warn('DownloadsContext: refresh failed', err);
    }
  }, [profileId]);

  // Persist the manifest so the offline grid renders with no server.
  // Only once we've actually fetched from the server — otherwise we'd
  // clobber the localStorage-loaded manifest with the initial default
  // before the first fetch completes.
  useEffect(() => {
    if (didFetch.current) localStorage.setItem(`kt-manifest-${profileId}`, JSON.stringify(manifest));
  }, [manifest, profileId]);
  useEffect(() => {
    const cached = localStorage.getItem(`kt-manifest-${profileId}`);
    if (cached) { try { setManifest(JSON.parse(cached)); } catch { /* ignore */ } }
    refresh();
  }, [profileId, refresh]);

  // Load which videos this profile has flagged "save for download".
  useEffect(() => {
    if (!profileId) { setFlaggedIds([]); return; }
    fetch(`/api/offline/flags/${profileId}`)
      .then(r => r.ok ? r.json() : { flaggedIds: [] })
      .then(d => setFlaggedIds(d.flaggedIds || []))
      .catch(() => {});
  }, [profileId]);

  const isFlagged = useCallback((id) => flaggedIds.includes(id), [flaggedIds]);

  const flag = useCallback(async (videoId) => {
    if (!profileId) return;
    setFlaggedIds(ids => ids.includes(videoId) ? ids : [...ids, videoId]); // optimistic
    try {
      await fetch('/api/offline/flag', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile_id: profileId, video_id: videoId }),
      });
    } catch { setFlaggedIds(ids => ids.filter(i => i !== videoId)); }
  }, [profileId]);

  const unflag = useCallback(async (videoId) => {
    if (!profileId) return;
    setFlaggedIds(ids => ids.filter(i => i !== videoId)); // optimistic
    try {
      await fetch(`/api/offline/flag/${profileId}/${videoId}`, { method: 'DELETE' });
    } catch { setFlaggedIds(ids => ids.includes(videoId) ? ids : [...ids, videoId]); }
  }, [profileId]);

  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  const isDownloaded = useCallback((id) => downloadedIds.includes(id), [downloadedIds]);

  // Fresh object URL each call — the underlying MP4 is already in Cache
  // Storage, so re-creating the blob URL is cheap. Not memoized: memoizing
  // per-video-id retained every blob URL (and its ~50-150MB backing Blob)
  // for the life of the provider, so playing through a multi-hour stash
  // could pin 1GB+ of memory that was never revoked until removeAll().
  const getLocalUrl = useCallback(async (id) => getVideoBlobUrl(id), []);

  // Pull a specific profile's downloaded videos onto THIS device's cache.
  // Fetches that profile's manifest so it works from the admin panel regardless
  // of which child profile is currently active. onProgress({done,total}).
  const syncProfileToDevice = useCallback(async (pid, onProgress) => {
    await requestPersistent();
    let items = [];
    try {
      const res = await fetch(`/api/offline/manifest/${pid}`);
      if (res.ok) items = (await res.json()).items || [];
    } catch { /* offline / no manifest */ }
    let done = 0;
    for (const it of items) {
      try {
        if (!(await hasVideo(it.video_id))) {
          const res = await fetch(`/api/offline/media/${it.video_id}`);
          if (res.ok) await cacheVideoResponse(it.video_id, res.clone());
        }
        if (it.thumbnail_url) {
          try { await fetch(it.thumbnail_url, { mode: 'no-cors' }); } catch { /* non-fatal */ }
        }
      } catch (err) {
        console.warn(`DownloadsContext: sync failed for ${it.video_id}`, err);
      } finally {
        done++; onProgress?.({ done, total: items.length });
      }
    }
    await refresh();
  }, [refresh]);

  // Pull every manifest item that isn't cached yet. onProgress({done,total}).
  const syncToDevice = useCallback(async (onProgress) => {
    await requestPersistent();
    const items = manifest.items || [];
    let done = 0;
    for (const it of items) {
      try {
        if (!(await hasVideo(it.video_id))) {
          const res = await fetch(`/api/offline/media/${it.video_id}`);
          if (res.ok) await cacheVideoResponse(it.video_id, res.clone());
        }
        // Warm the thumbnail into the Workbox image cache (the SW intercepts this
        // fetch) so the Downloads grid shows thumbnails offline — remote i.ytimg
        // URLs are otherwise blank without a network connection.
        if (it.thumbnail_url) {
          try { await fetch(it.thumbnail_url, { mode: 'no-cors' }); } catch { /* non-fatal */ }
        }
      } catch (err) {
        console.warn(`DownloadsContext: sync failed for ${it.video_id}`, err);
      } finally {
        done++; onProgress?.({ done, total: items.length });
      }
    }
    await refresh();
  }, [manifest, refresh]);

  const removeAll = useCallback(async () => {
    await deleteAllVideos();
    await refresh();
  }, [refresh]);

  return (
    <Ctx.Provider value={{ manifest, downloadedIds, isDownloaded, getLocalUrl, syncToDevice, syncProfileToDevice, removeAll, storage, online, refresh, flaggedIds, isFlagged, flag, unflag }}>
      {children}
    </Ctx.Provider>
  );
}

export const useDownloads = () => useContext(Ctx);
