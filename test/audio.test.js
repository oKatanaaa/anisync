import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeAudio } from '../server/audio.js';
import { run, ffprobeJson } from '../server/ffmpeg.js';

test('audio encoding reports liveness and publishes a complete, decodable track', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.flac');
  const target = path.join(dir, 'track.m4a');
  const source = await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000:duration=180', '-ac', '6', '-c:a', 'flac', input]);
  assert.equal(source.code, 0, source.stderr);
  let progress = '';
  await encodeAudio({ input, stream: '0:a:0', target, duration: 180, stallMs: 1000,
    onStdout: (chunk) => { progress += chunk; } });
  assert.match(progress, /out_time_us=/, 'the watchdog receives progress during a quiet encode');
  assert.match(progress, /progress=end/);
  const info = await ffprobeJson(target);
  assert.ok(Number(info.streams[0].duration) >= 179.9);
  const decode = await run('ffmpeg', ['-v', 'error', '-i', target, '-f', 'null', '-']);
  assert.equal(decode.code, 0, decode.stderr);
  assert.equal(decode.stderr, '');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['source.flac', 'track.m4a']);
});

test('failed or short audio cannot replace a published track or leave a partial output', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-failure-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.wav');
  const target = path.join(dir, 'track.m4a');
  const source = await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=duration=2', input]);
  assert.equal(source.code, 0, source.stderr);
  await fs.writeFile(target, 'previous published rendition');
  await assert.rejects(encodeAudio({ input, stream: '0:a:0', target, duration: 20 }), /Incomplete audio/);
  assert.equal(await fs.readFile(target, 'utf8'), 'previous published rendition');
  await assert.rejects(encodeAudio({ input, stream: '0:a:9', target, duration: 2 }), /Audio encoding failed/);
  assert.equal(await fs.readFile(target, 'utf8'), 'previous published rendition');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['source.wav', 'track.m4a']);
});
