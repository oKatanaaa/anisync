import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeAudio, measuredAudioDuration } from '../server/audio.js';
import { run, ffprobeJson } from '../server/ffmpeg.js';

// The library reads its directories from config at import time, so the temp
// dirs have to exist before server/media.js is imported below.
const libRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-lib-'));
process.env.MEDIA_DIR = path.join(libRoot, 'media');
process.env.CACHE_DIR = path.join(libRoot, 'cache');
await fs.mkdir(process.env.MEDIA_DIR, { recursive: true });
process.on('exit', () => fs.rm(libRoot, { recursive: true, force: true }).catch(() => {}));

test('audio encoding reports liveness and publishes a complete, decodable track', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.flac');
  const target = path.join(dir, 'track.m4a');
  const source = await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000:duration=180', '-ac', '6', '-c:a', 'flac', input]);
  assert.equal(source.code, 0, source.stderr);
  let progress = '';
  await encodeAudio({ input, stream: '0:a:0', target, stallMs: 1000,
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

test('an alternate dub shorter than the episode is published as-is', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-dub-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'movie.mkv');
  const target = path.join(dir, 'track.m4a');
  // The dub is a different edit: 0.8 s shorter than the container.
  const source = await run('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=11.2',
    '-t', '12', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', input]);
  assert.equal(source.code, 0, source.stderr);
  const container = Number((await ffprobeJson(input)).format.duration);
  assert.ok(container >= 12, `fixture container duration ${container}`);

  const actual = await encodeAudio({ input, stream: '0:a:0', target });
  assert.ok(actual > 0 && actual < container, `dub is shorter than the container (${actual} vs ${container})`);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['movie.mkv', 'track.m4a'], 'the dub was published, not left as a partial');
});

test('a missing stream duration tag is measured from the container', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'untagged.mkv');
  // Matroska routinely omits per-stream duration; only the container has one.
  const made = await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000:duration=11.2', '-c:a', 'aac', file]);
  assert.equal(made.code, 0, made.stderr);
  const info = await ffprobeJson(file);
  assert.equal(info.streams[0].duration, undefined, 'fixture really has no stream duration tag');
  const measured = measuredAudioDuration(info);
  assert.ok(measured > 11 && measured < 12, `measured ${measured}s from the container`);

  // An unmeasurable track reports 0 rather than NaN.
  assert.equal(measuredAudioDuration({ streams: [{ codec_type: 'audio' }], format: {} }), 0);
  assert.equal(measuredAudioDuration({ streams: [], format: { duration: '12' } }), 0);
  // A container duration only counts when the file is audio-only; a video
  // stream would vouch for audio that is not there.
  assert.equal(measuredAudioDuration({
    streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
    format: { duration: '1400' },
  }), 0);
});

test('a failed encode cannot replace a published track or leave a partial output', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-audio-failure-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.wav');
  const target = path.join(dir, 'track.m4a');
  const source = await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=duration=2', input]);
  assert.equal(source.code, 0, source.stderr);
  await fs.writeFile(target, 'previous published rendition');
  await assert.rejects(encodeAudio({ input, stream: '0:a:9', target }), /Audio encoding failed/);
  assert.equal(await fs.readFile(target, 'utf8'), 'previous published rendition');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['source.wav', 'track.m4a']);
});

test('a reload serves a published short track and does not inherit an old failure', async (t) => {
  const { Library } = await import('../server/media.js');
  const mediaDir = process.env.MEDIA_DIR;
  const file = path.join(mediaDir, 'Sticky Dub - 01.mkv');
  const made = await run('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=11.2',
    '-t', '12', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-metadata:s:a:0', 'language=jpn', '-metadata:s:a:1', 'language=rus', file]);
  assert.equal(made.code, 0, made.stderr);
  t.after(() => fs.rm(file, { force: true }));

  const first = new Library({});
  await first.scan();
  const item = [...first.items.values()].find((entry) => entry.title.startsWith('Sticky Dub'));
  assert.ok(item, 'episode scanned');
  assert.equal(item.audios.length, 2);
  assert.equal(item.audios[1].muxed, false, 'the second track is a separate rendition');

  // A previously failed track, with a good (short) encode sitting on disk.
  const cache = path.join(process.env.CACHE_DIR, item.id);
  await fs.mkdir(path.join(cache, 'audio'), { recursive: true });
  await fs.writeFile(path.join(cache, 'video.mp4'), 'rendition');
  const stat = await fs.stat(file);
  await fs.writeFile(path.join(cache, 'meta.json'), JSON.stringify({
    stamp: `${stat.size}:${stat.mtimeMs}`,
    duration: item.duration,
    audios: item.audios.map((a) => ({ index: a.index, label: a.label, lang: a.lang, channels: a.channels, missing: a.index === 1 })),
  }));
  await encodeAudio({ input: file, stream: '0:a:1', target: path.join(cache, 'audio', '1.m4a') });

  const reloaded = new Library({});
  await reloaded.scan();
  const track = reloaded.list().find((m) => m.id === item.id).audioTracks[1];
  assert.equal(track.missing, false, 'a file on disk is never reported unavailable because of an old run');
  assert.match(track.url, /\/audio\/1\.m4a/);
});
