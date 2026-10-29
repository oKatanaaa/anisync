/** Real fullscreen, chat delivery and playback on an isolated local server. */
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'anisync-chat-'));
const output = process.env.CHAT_TEST_OUT || temp;
await fs.mkdir(output, { recursive: true });
const media = path.join(temp, 'media');
await fs.mkdir(media);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, message, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(100); }
  throw new Error(`Timed out: ${message}`);
}
const free = http.createServer();
await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve));
const port = free.address().port;
await new Promise((resolve) => free.close(resolve));
const base = `http://127.0.0.1:${port}`;
const browsers = [];
const errors = [];
let logs = '';
let server;
try {
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=12',
    '-t', '180', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
    path.join(media, 'Chat preview.mp4')], { timeout: 90_000 });
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: root, env: { ...process.env, PORT: String(port), BIND: '127.0.0.1', PASSWORD: '', MEDIA_DIR: media,
      CACHE_DIR: path.join(temp, 'cache'), ENCODER: 'x264', SUBTITLES: 'off', MAX_VIDEO_KBPS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (data) => { logs = (logs + data).slice(-10_000); });
  await until(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }, 'server');
  const library = async () => (await (await fetch(`${base}/api/library`)).json()).media[0];
  await until(async () => Boolean(await library()), 'library scan');
  const id = (await library()).id;
  await fetch(`${base}/api/media/${id}/prepare`, { method: 'POST' });
  await until(async () => (await library()).prepared, 'prepared preview', 90_000);
  const viewer = async (name) => {
    const browser = await puppeteer.launch({ headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
      args: ['--no-sandbox', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling'],
    });
    browsers.push(browser);
    const page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewport({ width: 1600, height: 900 });
    await page.goto(base);
    await page.waitForSelector('#joinButton:not([disabled])');
    await page.type('#nameInput', name);
    await page.click('#joinButton');
    await page.waitForFunction(() => window.__sync?.snapshot().users > 0);
    return page;
  };
  const a = await viewer('Alex');
  const b = await viewer('Sam');
  console.log('Joined two local viewers');
  const send = async (page, text) => {
    await page.type('#chatInput', text);
    await page.keyboard.press('Enter');
    await page.waitForFunction((text) => document.getElementById('messages').textContent.includes(text), {}, text);
  };
  const revealControls = async () => {
    const box = await a.$eval('#stage', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + 20, y: r.y + 20 }; });
    await a.mouse.move(box.x + 1, box.y + 1);
    await a.mouse.move(box.x, box.y);
    await a.waitForFunction(() => Number(getComputedStyle(document.getElementById('controls')).opacity) > 0.99);
  };
  const fullscreen = async () => {
    await revealControls();
    await a.click('#fsBtn');
    await a.waitForFunction(() => document.fullscreenElement?.id === 'watchLayout');
  };
  const capture = async (filename) => {
    const points = await a.$eval('#video', (video) => {
      const r = video.getBoundingClientRect();
      const scale = Math.min(r.width / video.videoWidth, r.height / video.videoHeight);
      const width = video.videoWidth * scale;
      const height = video.videoHeight * scale;
      return [0.1, 0.28, 0.45, 0.62, 0.78, 0.94].map((x) => [
        Math.round(r.left + (r.width - width) / 2 + width * x),
        Math.round(r.top + (r.height - height) / 2 + height * 0.15),
      ]);
    });
    const data = await a.screenshot({ path: path.join(output, filename) });
    return { data: Buffer.from(data).toString('base64'), points };
  };
  await a.click('[data-tab="library"]');
  await a.click('.card-open');
  await until(async () => a.evaluate(() => window.__sync.snapshot().readyState >= 3), 'decoded preview');
  await a.click('#playBtn');
  await until(async () => a.evaluate(() => { const s = window.__sync.snapshot(); return s.playing && !s.buffering && s.currentTime > 0.5; }), 'playing preview');
  await send(b, 'Ready for the next episode?');
  await send(a, 'Ready! Opening fullscreen now.');
  console.log('Preview playing and chat delivered');
  await fullscreen();
  await a.waitForSelector('#chatInput', { visible: true });
  const before = await a.evaluate(() => window.__sync.snapshot());
  await send(a, 'I can chat while watching in fullscreen.');
  await b.waitForFunction(() => document.getElementById('messages').textContent.includes('I can chat while watching in fullscreen.'));
  await send(b, 'Nice, the video stays beside the chat.');
  await a.type('#chatInput', 'f m k c space — still typing');
  await sleep(3300);
  assert.equal(await a.evaluate(() => document.activeElement.id), 'chatInput', 'idle controls must not steal composer focus');
  const after = await a.evaluate(() => window.__sync.snapshot());
  assert.equal(after.playing, true, 'typing playback shortcuts must not pause');
  assert.ok(after.currentTime > before.currentTime + 2, 'video keeps advancing while chatting');
  assert.equal(await a.evaluate(() => document.fullscreenElement?.id), 'watchLayout');
  assert.equal(await a.$eval('#video', (video) => video.muted), false, 'typing m must not mute');
  await a.$eval('#chatInput', (e) => { e.value = 'This layout feels good!'; });
  await revealControls();
  await a.click('#playBtn');
  await a.waitForFunction(() => !window.__sync.snapshot().playing && document.getElementById('video').paused);
  const openFrame = await capture('fullscreen-chat-open.png');
  const openWidth = await a.$eval('#stage', (e) => e.clientWidth);
  await a.click('#hideChatBtn');
  assert.equal(await a.$eval('#chatToggleBtn', (e) => e.getAttribute('aria-expanded')), 'false');
  assert.ok(await a.$eval('#stage', (e) => e.clientWidth) > openWidth, 'collapsing expands the video');
  await send(b, 'Messages still arrive while chat is collapsed.');
  await a.waitForFunction(() => document.getElementById('messages').textContent.includes('Messages still arrive while chat is collapsed.'));
  await revealControls();
  const closedFrame = await capture('fullscreen-chat-collapsed.png');
  const colors = await a.evaluate(async (frames) => Promise.all(frames.map(async ({ data, points }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3));
  })), [openFrame, closedFrame]);
  assert.ok(colors[0].every((rgb, i) => rgb.every((value, c) => Math.abs(value - colors[1][i][c]) <= 3)),
    `opening chat preserves rendered video colors: ${JSON.stringify(colors)}`);
  await a.click('#chatToggleBtn');
  assert.equal(await a.$eval('#chatInput', (e) => e.value), 'This layout feels good!', 'draft survives toggling');
  const position = await a.evaluate(() => window.__sync.snapshot().currentTime);
  await revealControls();
  await a.click('[data-skip="15"]');
  await until(async () => a.evaluate((position) => Math.abs(window.__sync.snapshot().currentTime - position - 15) < 0.5, position), 'fullscreen seek control');
  assert.equal(await a.evaluate(() => window.__sync.snapshot().playing), false, 'seek preserves paused state');
  await a.click('#muteBtn');
  assert.equal(await a.$eval('#video', (video) => video.muted), true, 'mute control remains usable beside chat');
  await a.click('#muteBtn');
  await a.click('#chatInput');
  await a.keyboard.press('Escape');
  assert.notEqual(await a.evaluate(() => document.activeElement.id), 'chatInput', 'Escape releases composer focus');
  // CDP key events do not invoke Chrome's native Escape-to-exit behavior.
  await revealControls();
  await a.click('#fsBtn');
  await until(async () => a.evaluate(() => !document.fullscreenElement), 'fullscreen button exits');
  assert.equal(await a.$eval('.tab.active', (e) => e.dataset.tab), 'chat');
  await a.waitForFunction(() => getComputedStyle(document.querySelector('.fullscreen-chat-title')).display === 'none');
  const videoBox = await a.$eval('#video', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await a.mouse.click(videoBox.x, videoBox.y, { count: 2 });
  await a.waitForFunction(() => document.fullscreenElement?.id === 'watchLayout');
  assert.equal(await a.evaluate(() => window.__sync.snapshot().playing), false, 'double-click does not change playback');
  await a.keyboard.press('f');
  await a.waitForFunction(() => !document.fullscreenElement);
  await a.click('[data-tab="library"]');
  await fullscreen();
  await a.waitForSelector('#chatInput', { visible: true });
  await a.evaluate(() => document.exitFullscreen());
  await a.waitForSelector('#panel-library', { visible: true });
  assert.equal(await a.$eval('.tab.active', (e) => e.dataset.tab), 'library', 'fullscreen preserves the normal sidebar tab');
  await revealControls();
  await a.click('#chatToggleBtn');
  await a.waitForSelector('#chatInput', { visible: true });
  await a.click('#hideChatBtn');
  await a.reload();
  await a.waitForSelector('#joinButton:not([disabled])');
  await a.click('#joinButton');
  await a.waitForFunction(() => window.__sync?.snapshot().users > 0);
  assert.equal(await a.$eval('#sidebar', (e) => e.hidden), true, 'collapsed preference survives reload');
  await revealControls();
  await a.click('#chatToggleBtn');
  await a.waitForSelector('#chatInput', { visible: true });
  await a.click('[data-tab="library"]');
  await a.click('#hideChatBtn');
  await a.click('#chatToggleBtn');
  await a.waitForSelector('#chatInput', { visible: true });
  await fullscreen();
  for (const [width, height] of [[1280, 800], [880, 600], [640, 360], [320, 640]]) {
    await a.setViewport({ width, height });
    await revealControls();
    const fits = await a.evaluate(() => {
      const stage = document.getElementById('stage').getBoundingClientRect();
      const sidebar = document.getElementById('sidebar').getBoundingClientRect();
      const input = document.getElementById('chatInput').getBoundingClientRect();
      const send = document.querySelector('#chatForm button').getBoundingClientRect();
      const controls = document.getElementById('controls').getBoundingClientRect();
      return stage.width > 0 && stage.right <= sidebar.left + 1 && sidebar.right <= innerWidth + 1
        && input.width >= 60 && input.top >= 0 && send.bottom <= innerHeight && controls.top >= 0
        && [...document.querySelectorAll('#controls button')].every((button) => {
          const r = button.getBoundingClientRect();
          return !r.width || (r.left >= stage.left && r.right <= stage.right + 1 && r.top >= 0 && r.bottom <= innerHeight);
        });
    });
    assert.ok(fits, `fullscreen chat and controls fit ${width}x${height}`);
    await a.evaluate(() => document.exitFullscreen());
    await until(async () => a.evaluate(() => !document.fullscreenElement), 'leave fullscreen for normal layout');
    assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `normal layout fits ${width}px`);
    await fullscreen();
  }
  await a.setViewport({ width: 1600, height: 900 });
  await a.evaluate(() => document.exitFullscreen());
  await a.screenshot({ path: path.join(output, 'windowed-chat.png') });
  assert.deepEqual(errors, [], 'browser stays free of uncaught errors');
  console.log(`PASS fullscreen chat delivery, uninterrupted playback, unchanged video colors, typing, usable player controls, draft/history retention, toggle preference, tab restoration, and responsive layouts. Screenshots: ${output}`);
} catch (error) {
  console.error(error.stack);
  console.error(logs);
  throw error;
} finally {
  for (const browser of browsers) {
    const timer = setTimeout(() => browser.process()?.kill(), 5000);
    try { await browser.close(); } finally { clearTimeout(timer); }
  }
  server?.kill();
}
