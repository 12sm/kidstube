// backend/tests/ytdlp_download.test.js
const path = require('path');

jest.mock('child_process', () => ({ spawn: jest.fn() }));
const { spawn } = require('child_process');
const fs = require('fs');

function fakeProc(exitCode = 0) {
  const handlers = {};
  return {
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: (evt, cb) => { handlers[evt] = cb; if (evt === 'close') setImmediate(() => cb(exitCode)); },
    kill: () => {},
    _handlers: handlers,
  };
}

test('downloadVideo builds the right args and returns file info', async () => {
  spawn.mockReturnValue(fakeProc(0));
  const destDir = path.join(require('os').tmpdir(), 'kt-dl-test');
  fs.mkdirSync(destDir, { recursive: true });
  const target = path.join(destDir, 'abc123.mp4');
  fs.writeFileSync(target, 'x'.repeat(2048)); // simulate downloaded file

  const { downloadVideo } = require('../src/ytdlp');
  const res = await downloadVideo('abc123', destDir, { format: '18' });

  const args = spawn.mock.calls[0][1];
  expect(args).toContain('-f');
  expect(args).toContain('18');
  expect(args.join(' ')).toContain('abc123');
  expect(res.filePath).toBe(target);
  expect(res.fileSize).toBe(2048);
  fs.rmSync(destDir, { recursive: true, force: true });
});

test('downloadVideo rejects when yt-dlp exits non-zero', async () => {
  spawn.mockReturnValue(fakeProc(1));
  const destDir = path.join(require('os').tmpdir(), 'kt-dl-test2');
  fs.mkdirSync(destDir, { recursive: true });
  const { downloadVideo } = require('../src/ytdlp');
  await expect(downloadVideo('failvid', destDir, {})).rejects.toThrow();
  fs.rmSync(destDir, { recursive: true, force: true });
});
