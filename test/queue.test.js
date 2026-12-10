import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from '../server/ffmpeg.js';

// The library reads its directories from config at import time, so the temp
// dirs have to exist before server/media.js is imported below.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-queue-'));
process.env.MEDIA_DIR = path.join(root, 'media');
process.env.CACHE_DIR = path.join(root, 'cache');
await fs.mkdir(process.env.MEDIA_DIR, { recursive: true });
process.on('exit', () => fs.rm(root, { recursive: true, force: true }).catch(() => {}));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, fn, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`Timed out: ${what}`);
}

async function episode(name) {
  const file = path.join(process.env.MEDIA_DIR, name);
  const made = await run('ffmpeg', ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', file]);
  assert.equal(made.code, 0, made.stderr);
  return file;
}

test('a second prepare joins the queue instead of looking ignored', async (t) => {
  const files = await Promise.all([episode('Queue - 01.mkv'), episode('Queue - 02.mkv')]);
  t.after(() => Promise.all(files.map((file) => fs.rm(file, { force: true }))));

  const events = [];
  const { Library } = await import('../server/media.js');
  const library = new Library({ onEvent: (evt) => events.push(evt.type) });
  await library.scan();

  const [first, second] = [...library.items.values()]
    .filter((item) => item.title.startsWith('Queue -'))
    .sort((a, b) => a.title.localeCompare(b.title));
  assert.ok(first && second, 'both episodes scanned');

  const running = library.prepare(first.id);
  const queued = library.prepare(second.id);
  assert.equal(library.prepare(second.id), queued, 'a repeated click joins the same job');

  // The second episode waits for the single encode slot: it is not prepared,
  // not preparing, and the client can see both facts.
  await until('the first encode starts', () => first.preparing);
  const waitingRow = library.list().find((m) => m.id === second.id);
  assert.equal(waitingRow.prepared, false);
  assert.equal(waitingRow.preparing, false, 'queued is not the same as preparing');
  assert.equal(waitingRow.queued, true);
  assert.equal(waitingRow.queuePosition, 1, 'next up after the running job');
  assert.equal(library.list().find((m) => m.id === first.id).queued, false, 'the running job left the queue');
  assert.ok(events.includes('queued'), 'clients are told to re-read the library');

  await Promise.all([running, queued]);
  const doneRow = library.list().find((m) => m.id === second.id);
  assert.equal(doneRow.prepared, true, 'the queued job ran once the slot was free');
  assert.equal(doneRow.queued, false);
  assert.equal(doneRow.queuePosition, null);
});
