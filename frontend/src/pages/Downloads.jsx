import React from 'react';
import VideoCard from '../components/VideoCard.jsx';
import BottomNav from '../components/BottomNav.jsx';
import { useDownloads } from '../contexts/DownloadsContext.jsx';

export default function Downloads() {
  const { manifest, downloadedIds, removeAll, storage } = useDownloads();
  const items = (manifest.items || []).filter(it => downloadedIds.includes(it.video_id));

  const clearDevice = async () => {
    if (!confirm('Remove all downloaded videos from this device? You can re-download them from the banner.')) return;
    await removeAll();
  };
  const usedMb = storage?.usage ? Math.round(storage.usage / 1e6) : null;

  return (
    <div className="min-h-screen bg-yt-bg pb-24">
      {/* ── Header ── */}
      <div
        className="sticky top-0 z-20 bg-yt-bg/95 backdrop-blur-sm"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex items-center justify-between px-4 py-3">
          <h1 className="text-yt-text text-xl font-bold">Downloads</h1>
          {downloadedIds.length > 0 && (
            <button onClick={clearDevice} className="text-yt-muted text-xs border border-yt-border rounded-full px-3 py-1">
              Remove from this iPad{usedMb ? ` (${usedMb} MB)` : ''}
            </button>
          )}
        </div>
      </div>

      {items.length === 0 && (
        <p className="text-yt-muted text-sm px-4">No downloaded videos yet. A parent can add some from the admin panel.</p>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-y-2">
        {items.map(v => <VideoCard key={v.video_id} video={v} />)}
      </div>

      <BottomNav />
    </div>
  );
}
