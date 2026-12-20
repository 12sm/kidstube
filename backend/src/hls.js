'use strict';
// Build HLS (fMP4, byte-range) playlists straight from YouTube's DASH files.
// No ffmpeg and no re-encode: the server only writes small text playlists and
// proxies byte ranges, so iOS/Safari (native HLS) can play 720p/1080p whose
// video and audio live in separate files.

// Parse a 'sidx' box (the segment index at index_range) into segments.
// buf = the bytes of index_range; indexEnd = last byte offset of that range.
function parseSidx(buf, indexEnd) {
  let p = 0;
  const size = buf.readUInt32BE(0);
  if (buf.toString('latin1', 4, 8) !== 'sidx') throw new Error('not a sidx box');
  p = 8;
  const version = buf.readUInt8(p); p += 4;       // version + flags
  p += 4;                                          // reference_ID
  const timescale = buf.readUInt32BE(p); p += 4;
  let first;
  if (version === 0) { p += 4; first = buf.readUInt32BE(p); p += 4; }              // earliest_pts, first_offset
  else { p += 8; first = Number(buf.readBigUInt64BE(p)); p += 8; }
  p += 2;                                          // reserved
  const count = buf.readUInt16BE(p); p += 2;
  let offset = indexEnd + 1 + first;
  const segs = [];
  for (let i = 0; i < count; i++) {
    const ref = buf.readUInt32BE(p); p += 4;
    const dur = buf.readUInt32BE(p); p += 4;
    p += 4;                                        // SAP info
    const len = ref & 0x7fffffff;
    if (ref & 0x80000000) throw new Error('hierarchical sidx not supported');
    segs.push({ offset, length: len, duration: dur / timescale });
    offset += len;
  }
  if (!segs.length || size > buf.length) throw new Error('empty or truncated sidx');
  return segs;
}

function mediaPlaylist(uri, init, segs) {
  const target = Math.ceil(Math.max(...segs.map(s => s.duration)));
  const lines = [
    '#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${target}`,
    '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MAP:URI="${uri}",BYTERANGE="${init.end - init.start + 1}@${init.start}"`,
  ];
  for (const s of segs) {
    lines.push(`#EXTINF:${s.duration.toFixed(3)},`, `#EXT-X-BYTERANGE:${s.length}@${s.offset}`, uri);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

// variants: [{ key, height, width, fps, bandwidth, codecs }]; audio: { codecs, bandwidth }
function masterPlaylist(base, variants, audio) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="audio",DEFAULT=YES,AUTOSELECT=YES,URI="${base}/a.m3u8"`];
  for (const v of variants) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth + audio.bandwidth},RESOLUTION=${v.width}x${v.height},FRAME-RATE=${v.fps || 30},CODECS="${v.codecs},${audio.codecs}",AUDIO="aud"`,
      `${base}/v${v.key}.m3u8`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { parseSidx, mediaPlaylist, masterPlaylist };
