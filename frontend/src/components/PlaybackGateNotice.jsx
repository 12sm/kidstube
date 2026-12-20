import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { usePlayerContext } from '../contexts/PlayerContext.jsx';

function formatDuration(secs) {
  if (!secs) return null;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function postParent(path, body) {
  try {
    const r = await fetch(`/api/parent/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data };
  } catch {
    return { status: 0, ok: false, data: { error: "Couldn't reach KidsTube. Try again." } };
  }
}

function errorText({ status, data }) {
  if (status === 429) return 'Too many tries. Wait a few minutes and try again.';
  if (status === 401) return data.tries_left != null ? `That's not it. ${data.tries_left} ${data.tries_left === 1 ? 'try' : 'tries'} left.` : "That's not it.";
  return data.error || 'Something went wrong.';
}

// Ticks every second while mounted (for the cooldown countdown).
function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function formatCountdown(msLeft) {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function clockTime(iso) {
  try { return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}

// Parent-only panel: passcode → why it was blocked for this child → allow or
// keep blocked. The passcode is checked by the server on both steps and only
// lives in this component's state while the panel is open. For a channel on a
// variety-limit cooldown (mode 'cooldown') the choice is "play once" instead:
// the video itself is fine, and the limit stays as it is.
const PIN_LENGTH = 6;

function ParentPanel({ videoId, profileId, onClose, onAllowed, mode = 'allow' }) {
  const [passcode, setPasscode] = useState('');
  const [info, setInfo] = useState(null); // { kid_name, video_title, reason }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null); // embed URL, parent session only

  // End the server-side parent session whenever the panel goes away.
  useEffect(() => () => {
    fetch('/api/parent/lock', { method: 'POST' }).catch(() => {});
  }, []);

  // Plays here in the panel, never in the kid player: no watch history,
  // interest scoring or progress tracking.
  const startPreview = async () => {
    setError(null);
    try {
      const r = await fetch(`/api/parent/preview/${encodeURIComponent(videoId)}?profile_id=${encodeURIComponent(profileId)}`);
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.embed_url) setPreview(d.embed_url);
      else setError(r.status === 401 ? 'Parent session timed out. Close and enter the passcode again.' : (d.error || 'Preview failed.'));
    } catch {
      setError("Couldn't reach KidsTube. Try again.");
    }
  };

  const unlock = async (code = passcode) => {
    if (!code || busy) return;
    setBusy(true); setError(null);
    const res = await postParent(`unlock/${encodeURIComponent(videoId)}`, { profile_id: profileId, passcode: code });
    setBusy(false);
    if (res.ok) setInfo(res.data);
    else { setError(errorText(res)); setPasscode(''); }
  };

  const cooldown = mode === 'cooldown';
  const allow = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    const res = await postParent(`${cooldown ? 'play-once' : 'override'}/${encodeURIComponent(videoId)}`, { profile_id: profileId, passcode });
    setBusy(false);
    if (res.ok) { setPasscode(''); onAllowed(); }
    else setError(errorText(res));
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 px-6" onClick={onClose}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl bg-yt-surface p-5 text-left shadow-xl" onClick={(e) => e.stopPropagation()}>
        {!info ? (
          <div>
            <p className="text-center text-base font-semibold text-yt-text">Parent passcode</p>
            <div className="mt-3 flex justify-center gap-3" aria-label={`${passcode.length} of ${PIN_LENGTH} digits entered`}>
              {Array.from({ length: PIN_LENGTH }, (_, i) => (
                <span key={i} className={`h-3 w-3 rounded-full ${i < passcode.length ? 'bg-yt-text' : 'border border-yt-muted'}`} />
              ))}
            </div>
            {error && <p className="mt-2 text-center text-sm text-red-400">{error}</p>}
            <div className="mx-auto mt-4 grid max-w-[15rem] grid-cols-3 gap-3">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'cancel', '0', 'back'].map((k) => {
                if (k === 'cancel') return (
                  <button key={k} type="button" onClick={onClose} className="h-14 rounded-full text-sm text-yt-muted">Cancel</button>
                );
                if (k === 'back') return (
                  <button key={k} type="button" disabled={busy || !passcode} onClick={() => setPasscode(passcode.slice(0, -1))}
                          className="h-14 rounded-full text-sm text-yt-muted disabled:opacity-40" aria-label="Delete">⌫</button>
                );
                return (
                  <button key={k} type="button" disabled={busy}
                          onClick={() => {
                            if (passcode.length >= PIN_LENGTH) return;
                            const next = passcode + k;
                            setPasscode(next);
                            if (next.length === PIN_LENGTH) unlock(next);
                          }}
                          className="h-14 rounded-full bg-yt-hover text-xl font-medium text-yt-text active:bg-yt-border disabled:opacity-50">
                    {k}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div>
            <p className="text-sm text-yt-muted">{cooldown ? `Channel break for ${info.kid_name}` : `Blocked for ${info.kid_name}`}</p>
            {info.video_title && <p className="mt-1 line-clamp-2 text-base font-medium text-yt-text">{info.video_title}</p>}
            <p className="mt-3 rounded-lg bg-yt-bg px-3 py-2 text-sm text-yt-text">
              {info.reason || 'No reason was saved.'}
              {cooldown && info.cooldown?.unlock_at && ` It opens again at ${clockTime(info.cooldown.unlock_at)}.`}
            </p>
            {cooldown ? null : preview ? (
              <div className="mt-3 aspect-video w-full overflow-hidden rounded-lg bg-black">
                <iframe src={preview} title="Parent preview" className="h-full w-full border-0"
                        allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowFullScreen />
              </div>
            ) : (
              <button onClick={startPreview} className="mt-3 w-full rounded-full border border-yt-border px-4 py-2 text-sm text-yt-text">
                Preview video
              </button>
            )}
            {error && <p className="mt-2 text-sm text-red-400">{error}</p>}
            <div className="mt-4 flex flex-col gap-2">
              <button onClick={allow} disabled={busy}
                      className="rounded-full bg-blue-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50">
                {busy ? '…' : cooldown ? `Play this one for ${info.kid_name}` : `Allow for ${info.kid_name}`}
              </button>
              <button onClick={onClose} disabled={busy}
                      className="rounded-full bg-yt-hover px-4 py-2.5 text-sm font-medium text-yt-text">
                {cooldown ? 'Keep the break' : 'Keep blocked'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Shown on the watch page while a video is being checked, and when it can't
// play: a friendly note, the blocked video (marked not available, with why)
// beside one approved video to watch instead, and a small Parent link.
export default function PlaybackGateNotice() {
  const { gate, openVideo, dismissGate, playAllowed, profileId } = usePlayerContext();
  const location = useLocation();
  const navigate = useNavigate();
  const [parentOpen, setParentOpen] = useState(false);
  useEffect(() => { setParentOpen(false); }, [gate?.videoId, gate?.status]);

  if (!gate || location.pathname !== `/watch/${gate.videoId}`) return null;

  if (gate.status === 'checking') {
    return (
      <div className="pointer-events-none fixed left-1/2 top-1/4 z-40 -translate-x-1/2 rounded-full bg-black/70 p-4">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-white/30 border-t-white" />
      </div>
    );
  }

  const s = gate.suggestion;
  const b = gate.blocked;
  const playSuggestion = () => {
    dismissGate();
    openVideo(s.video_id);
    navigate(`/watch/${s.video_id}`, { replace: true });
  };
  const goHome = () => { dismissGate(); navigate('/home'); };
  const canOverride = !!profileId && gate.reason !== 'not_found' && gate.reason !== 'no_profile';

  if (gate.reason === 'channel_cooldown') {
    return <CooldownNotice gate={gate} profileId={profileId} parentOpen={parentOpen} setParentOpen={setParentOpen} />;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-yt-bg/95 px-6"
         style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
      <div className="w-full max-w-xl text-center">
        <p className="text-2xl font-bold text-yt-text">{gate.notice}</p>

        {s && <p className="mt-2 text-base text-yt-muted">How about this one?</p>}

        <div className={`mt-5 grid gap-3 ${b && s ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {b && (
            <div className="overflow-hidden rounded-2xl bg-yt-card text-left opacity-80" aria-label="Not available">
              <div className="relative aspect-video w-full bg-black">
                {b.thumbnail_url && <img src={b.thumbnail_url} alt="" className="h-full w-full object-cover grayscale" />}
                <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                  <svg viewBox="0 0 24 24" className="h-8 w-8 fill-white/90"><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 0 1 6 0v3H9z" /></svg>
                </div>
              </div>
              <div className="px-3 py-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-yt-muted">Not available</p>
                <p className="mt-0.5 line-clamp-2 text-sm text-yt-muted">{b.title}</p>
                {b.reason && <p className="mt-1 line-clamp-3 text-xs italic text-yt-muted">Why: {b.reason}</p>}
              </div>
            </div>
          )}
          {s && (
            <button onClick={playSuggestion}
                    className="block overflow-hidden rounded-2xl bg-yt-card text-left shadow-lg active:scale-[0.98] transition-transform">
              <div className="relative aspect-video w-full bg-black">
                {s.thumbnail_url && <img src={s.thumbnail_url} alt="" className="h-full w-full object-cover" />}
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-yt-red/90">
                    <svg viewBox="0 0 24 24" className="ml-1 h-6 w-6 fill-white"><path d="M8 5v14l11-7z" /></svg>
                  </div>
                </div>
                {formatDuration(s.duration_seconds) && (
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-xs font-medium text-white">
                    {formatDuration(s.duration_seconds)}
                  </span>
                )}
              </div>
              <div className="px-3 py-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-yt-red">Watch this</p>
                <p className="mt-0.5 line-clamp-2 text-sm font-medium text-yt-text">{s.title}</p>
              </div>
            </button>
          )}
        </div>

        <button onClick={goHome} className="mt-5 rounded-full bg-yt-hover px-6 py-3 text-base font-medium text-yt-text">
          {s ? 'Go home' : 'Find another video'}
        </button>
      </div>

      {canOverride && (
        <button onClick={() => setParentOpen(true)} aria-label="Parent"
                className="absolute bottom-4 right-4 flex items-center gap-1.5 rounded-full bg-yt-hover px-4 py-2 text-sm text-yt-muted"
                style={{ marginBottom: 'env(safe-area-inset-bottom)' }}>
          <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current"><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 0 1 6 0v3H9z" /></svg>
          Parent
        </button>
      )}
      {parentOpen && (
        <ParentPanel
          videoId={gate.videoId}
          profileId={profileId}
          onClose={() => setParentOpen(false)}
          onAllowed={() => { setParentOpen(false); playAllowed(gate.videoId); }}
        />
      )}
    </div>
  );
}

function LockIcon({ className }) {
  return (
    <svg viewBox="0 0 24 24" className={className}><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 0 1 6 0v3H9z" /></svg>
  );
}

function SuggestionCard({ video, onPlay }) {
  return (
    <button onClick={onPlay}
            className="block overflow-hidden rounded-2xl bg-yt-card text-left shadow-lg active:scale-[0.98] transition-transform">
      <div className="relative aspect-video w-full bg-black">
        {video.thumbnail_url && <img src={video.thumbnail_url} alt="" className="h-full w-full object-cover" />}
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-yt-red/90">
            <svg viewBox="0 0 24 24" className="ml-1 h-5 w-5 fill-white"><path d="M8 5v14l11-7z" /></svg>
          </div>
        </div>
        {formatDuration(video.duration_seconds) && (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-xs font-medium text-white">
            {formatDuration(video.duration_seconds)}
          </span>
        )}
      </div>
      <div className="px-3 py-2">
        <p className="line-clamp-2 text-sm font-medium text-yt-text">{video.title}</p>
        {video.channel_name && <p className="mt-0.5 line-clamp-1 text-xs text-yt-muted">{video.channel_name}</p>}
      </div>
    </button>
  );
}

// Channel variety limit: he's watched this channel a lot lately. A friendly
// note, a live countdown to when the channel opens again, and two or three
// videos from other channels he can play right now. A parent can let this one
// video play once with the passcode.
function CooldownNotice({ gate, profileId, parentOpen, setParentOpen }) {
  const { openVideo, dismissGate } = usePlayerContext();
  const navigate = useNavigate();
  const now = useNow(1000);
  const unlockMs = gate.unlockAt ? Date.parse(gate.unlockAt) : NaN;
  const left = Number.isFinite(unlockMs) ? unlockMs - now : NaN;
  const open = Number.isFinite(left) && left <= 0;
  const suggestions = (gate.suggestions || (gate.suggestion ? [gate.suggestion] : [])).slice(0, 3);
  const b = gate.blocked;
  const channel = gate.cooldown?.channel_name || b?.channel_name || 'this channel';

  const play = (id) => {
    dismissGate();
    openVideo(id);
    navigate(`/watch/${id}`, { replace: true });
  };
  const goHome = () => { dismissGate(); navigate('/home'); };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-yt-bg/95 px-6 py-6"
         style={{ paddingTop: 'max(1.5rem, env(safe-area-inset-top))', paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))' }}>
      <div className="w-full max-w-2xl text-center">
        <p className="text-2xl font-bold text-yt-text">{gate.notice}</p>

        <div className="mx-auto mt-4 flex max-w-md items-center gap-3 rounded-2xl bg-yt-card p-3 text-left">
          <div className="relative h-14 w-24 flex-shrink-0 overflow-hidden rounded-lg bg-black">
            {b?.thumbnail_url && <img src={b.thumbnail_url} alt="" className="h-full w-full object-cover grayscale opacity-70" />}
            <div className="absolute inset-0 flex items-center justify-center bg-black/40">
              <LockIcon className="h-6 w-6 fill-white/90" />
            </div>
          </div>
          <div className="min-w-0">
            <p className="line-clamp-1 text-sm font-medium text-yt-text">{channel} is taking a break</p>
            {open ? (
              <p className="mt-0.5 text-base font-semibold text-green-400">It's open again!</p>
            ) : Number.isFinite(left) ? (
              <p className="mt-0.5 text-sm text-yt-muted">
                Back in <span className="font-mono text-lg font-semibold tabular-nums text-yt-text" aria-live="off">{formatCountdown(left)}</span>
              </p>
            ) : null}
          </div>
        </div>

        {open ? (
          <button onClick={() => play(gate.videoId)} className="mt-5 rounded-full bg-yt-red px-6 py-3 text-base font-medium text-white">
            Watch it now
          </button>
        ) : suggestions.length > 0 && (
          <>
            <p className="mt-5 text-base text-yt-muted">Try one of these!</p>
            <div className={`mt-3 grid gap-3 ${suggestions.length === 1 ? 'mx-auto max-w-xs grid-cols-1' : suggestions.length === 2 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3'}`}>
              {suggestions.map(v => <SuggestionCard key={v.video_id} video={v} onPlay={() => play(v.video_id)} />)}
            </div>
          </>
        )}

        <button onClick={goHome} className="mt-5 rounded-full bg-yt-hover px-6 py-3 text-base font-medium text-yt-text">
          {suggestions.length ? 'Go home' : 'Find another video'}
        </button>
      </div>

      {!!profileId && !open && (
        <button onClick={() => setParentOpen(true)} aria-label="Parent"
                className="absolute bottom-4 right-4 flex items-center gap-1.5 rounded-full bg-yt-hover px-4 py-2 text-sm text-yt-muted"
                style={{ marginBottom: 'env(safe-area-inset-bottom)' }}>
          <LockIcon className="h-4 w-4 fill-current" />
          Parent
        </button>
      )}
      {parentOpen && (
        <ParentPanel
          mode="cooldown"
          videoId={gate.videoId}
          profileId={profileId}
          onClose={() => setParentOpen(false)}
          // The server granted a one-time pass: re-run the play gate, which
          // uses it up and plays the video.
          onAllowed={() => { setParentOpen(false); dismissGate(); openVideo(gate.videoId); }}
        />
      )}
    </div>
  );
}
