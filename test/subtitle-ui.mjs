/** Real player: baked-to-movable subtitles, pointer interaction and persistence. */
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-subtitles-'));
const output = process.env.SUBTITLE_TEST_OUT || temp;
await fs.mkdir(output, { recursive: true });
const media = path.join(temp, 'media');
await fs.mkdir(media);
const free = http.createServer();
await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve));
const port = free.address().port;
await new Promise((resolve) => free.close(resolve));
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
let server, browser;
let logs = '';
const errors = [];
try {
  const captions = path.join(temp, 'captions.srt');
  await fs.writeFile(captions, '1\n00:00:00,000 --> 00:00:08,000\nЭто уже конспирология.\nСама знаешь, никаких улик у нас нет.\n\n2\n00:00:10,000 --> 00:00:29,000\n<i>Следующая строка</i>\n');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12',
    '-i', captions, '-map', '0:v', '-map', '1:s', '-map', '1:s', '-t', '30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:s', 'srt',
    '-metadata:s:s:0', 'title=Forced', '-metadata:s:s:1', 'title=Full',
    path.join(media, 'Subtitle preview.mkv')], { timeout: 30_000, stdio: 'pipe' });
  server = spawn(process.execPath, ['server/index.js'], { cwd: root,
    env: { ...process.env, PORT: String(port), BIND: '127.0.0.1', PASSWORD: '', MEDIA_DIR: media,
      CACHE_DIR: path.join(temp, 'cache'), ENCODER: 'x264', SUBTITLES: 'bake', MAX_VIDEO_KBPS: '0', X264_PRESET: 'ultrafast' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (data) => { logs = (logs + data).slice(-10_000); });
  await until(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }, 'server');
  const library = async () => (await (await fetch(`${base}/api/library`)).json()).media;
  await until(async () => (await library()).length > 0, 'library scan');
  const id = (await library())[0].id;
  await fetch(`${base}/api/media/${id}/prepare`, { method: 'POST' });
  await until(async () => (await library())[0].prepared, 'baked rendition');
  browser = await puppeteer.launch({ headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
    args: ['--no-sandbox', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewport({ width: 1440, height: 900 });
  const join = async () => {
    await page.goto(base);
    await page.waitForSelector('#joinButton:not([disabled])');
    await page.$eval('#nameInput', (input) => { input.value = 'Subtitle tester'; });
    await page.click('#joinButton');
    await page.waitForFunction(() => window.__sync?.snapshot().users > 0);
  };
  const click = (selector) => page.$eval(selector, (button) => button.click());
  const seek = async (at) => {
    await page.$eval('#seek', (range, at) => { range.value = at; range.dispatchEvent(new Event('change', { bubbles: true })); }, String(at));
    await until(() => page.$eval('#video', (v, at) => !v.seeking && Math.abs(v.currentTime - at) < 0.5, at), 'seek');
  };
  const visible = () => page.$eval('.subtitle-position', (box) => !box.classList.contains('hidden'));
  const bounds = () => page.$eval('.subtitle-position', (box) => {
    const r = box.getBoundingClientRect();
    const s = document.getElementById('stage').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.left, right: r.right,
      top: r.top, bottom: r.bottom, sx: s.left, sy: s.top, sr: s.right, sb: s.bottom };
  });
  await join();
  await click('[data-tab="library"]');
  await page.waitForSelector('.card-open');
  await click('.card-open');
  await page.waitForFunction(() => window.__sync.snapshot().readyState >= 3);
  await seek(2);
  assert.equal(await page.$eval('#video', (v) => v.textTracks.length), 0, 'styled subtitles stay burned in initially');

  // Hold the clean-build request to check that we never draw over burned text.
  let releaseBuild;
  const buildGate = new Promise((resolve) => { releaseBuild = resolve; });
  let requested = false;
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    try {
      if (request.method() === 'POST' && request.url().endsWith(`/api/media/${id}/prepare`)) {
        requested = true;
        await buildGate;
      }
      await request.continue();
    } catch { /* source swaps cancel requests */ }
  });
  await click('#subsBtn');
  await page.screenshot({ path: path.join(output, 'subtitle-menu-off.png') });
  await click('#moveSubsBtn');
  await until(() => requested, 'clean build requested');
  assert.equal(await visible(), false);
  assert.equal(await page.$eval('#video', (v) => v.textTracks.length), 0, 'no duplicate soft text while still on burned video');
  releaseBuild();
  await until(async () => (await library())[0].qualities.some((quality) => quality.cleanUrl), 'clean rendition');
  await until(visible, 'movable subtitles');
  assert.equal(await page.$eval('#video', (v) => v.textTracks[0].mode), 'hidden', 'native subtitles do not duplicate the overlay');
  assert.match(await page.$eval('.subtitle-position', (box) => box.textContent), /никаких улик/);
  await page.screenshot({ path: path.join(output, 'subtitle-menu-on.png') });
  await click('#subsBtn');
  const before = await bounds();
  const playbackBefore = await page.evaluate(() => window.__sync.snapshot());
  await page.mouse.move(before.x, before.y);
  await page.mouse.down();
  await page.mouse.move(before.x - 110, before.y - 90, { steps: 10 });
  await page.mouse.up();
  const moved = await bounds();
  assert.ok(moved.x < before.x - 90 && moved.y < before.y - 70, 'pointer moves both axes');
  const playbackAfter = await page.evaluate(() => window.__sync.snapshot());
  assert.equal(playbackAfter.playing, playbackBefore.playing, 'drag must not toggle playback');
  assert.ok(Math.abs(playbackAfter.currentTime - playbackBefore.currentTime) < 0.3, 'drag must not seek');
  await page.keyboard.press('ArrowUp');
  assert.ok((await bounds()).y < moved.y - 2, 'focused arrow keys move text');
  assert.ok(Math.abs((await page.evaluate(() => window.__sync.snapshot())).currentTime - playbackBefore.currentTime) < 0.3);
  const saved = await page.evaluate((id) => JSON.parse(localStorage.getItem(`anisync:subtitle-position:${id}`)), id);
  await page.screenshot({ path: path.join(output, 'subtitles-moved.png') });
  console.log('PASS baked-to-clean switch, no duplicated text, drag, keyboard and unchanged room playback');

  await join();
  await until(visible, 'position after reload');
  const restored = await page.evaluate((id) => JSON.parse(localStorage.getItem(`anisync:subtitle-position:${id}`)), id);
  assert.deepEqual(restored, saved, 'saved episode position survives reload');
  await click('#fsBtn');
  await page.waitForFunction(() => document.fullscreenElement?.id === 'watchLayout');
  await until(visible, 'fullscreen subtitles');
  const full = await bounds();
  await page.mouse.move(full.x, full.y);
  await page.mouse.down();
  await page.mouse.move(full.sr + 200, full.sy - 200, { steps: 12 });
  await page.mouse.up();
  const clamped = await bounds();
  assert.ok(clamped.left >= clamped.sx && clamped.right <= clamped.sr + 1 && clamped.top >= clamped.sy, 'drag stays inside fullscreen video stage');
  await page.screenshot({ path: path.join(output, 'subtitles-fullscreen.png') });
  await page.evaluate(() => document.exitFullscreen());
  await page.setViewport({ width: 420, height: 860 });
  await sleep(200);
  const narrow = await bounds();
  assert.ok(narrow.left >= narrow.sx && narrow.right <= narrow.sr + 1 && narrow.top >= narrow.sy, 'resize keeps text visible');
  await click('#subsBtn');
  await click('#resetSubsBtn');
  assert.equal(await page.$eval('.subtitle-position', (box) => box.style.left), '50%');
  await click('#subsBtn');
  const touch = await page.createCDPSession();
  const touchStart = await bounds();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchStart.x, y: touchStart.y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: touchStart.x + 25, y: touchStart.y - 25 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok((await bounds()).y < touchStart.y - 15, 'touch dragging moves subtitles without scrolling');
  await click('#subsBtn');
  await page.screenshot({ path: path.join(output, 'subtitles-mobile.png') });
  console.log('PASS persistence, fullscreen dragging, viewport bounds, reset and touch dragging');

  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluate(() => [...document.querySelectorAll('#subList button')].find((b) => b.textContent.includes('Off')).click());
  assert.equal(await visible(), false, 'Off removes movable text');
  await click('#subsBtn');
  await page.evaluate(() => [...document.querySelectorAll('#subList button')].find((b) => b.textContent.includes('Full')).click());
  await until(visible, 'alternate subtitle track');
  await seek(9);
  await until(async () => !await visible(), 'cue gap');
  await seek(12);
  await until(visible, 'next cue');
  assert.equal(await page.$eval('.subtitle-position i', (i) => i.textContent), 'Следующая строка');
  await click('#subsBtn');
  await click('#moveSubsBtn');
  assert.equal(await visible(), false);
  assert.equal(await page.$eval('#video', (v) => v.textTracks[0].mode), 'showing', 'disabling movement restores native subtitle layout');
  const otherContext = await browser.createBrowserContext();
  const other = await otherContext.newPage();
  await other.goto(base);
  await other.waitForSelector('#joinButton:not([disabled])');
  await other.type('#nameInput', 'Other viewer');
  await other.click('#joinButton');
  await other.waitForFunction(() => window.__sync?.snapshot().readyState >= 3);
  assert.equal(await other.$eval('#video', (v) => v.textTracks.length), 0, 'another viewer keeps their original styled subtitles');
  assert.equal(await other.$eval('.subtitle-position', (box) => box.classList.contains('hidden')), true);
  await otherContext.close();
  assert.deepEqual(errors, []);
  console.log(`PASS track switching, cue timing, inline formatting and native layout. Evidence: ${output}`);
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await browser?.close();
  server?.kill();
}
