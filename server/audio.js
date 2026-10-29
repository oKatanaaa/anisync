import fs from 'node:fs/promises';
import { run, ffprobeJson } from './ffmpeg.js';

// Match the player's 150 ms end-of-media allowance so readiness can finish.
export const hasCompleteAudio = (actual, expected) =>
  Number.isFinite(actual) && actual > 0 && (!(expected > 0) || actual >= expected - 0.15);

/** Publish only a complete audio rendition; progress keeps the stall watchdog alive. */
export async function encodeAudio({ input, stream, target, duration, onStdout, stallMs = 120_000 }) {
  const temp = `${target}.partial.mp4`;
  try {
    const { code, stderr } = await run('ffmpeg', [
      '-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', input,
      '-map', stream, '-ac', '2', '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', temp,
    ], { stallMs, maxRuntimeMs: 6 * 3600_000, onStdout });
    if (code !== 0) throw new Error(`Audio encoding failed: ${stderr.slice(-600)}`);
    const info = await ffprobeJson(temp);
    const actual = Number(info.streams.find((s) => s.codec_type === 'audio')?.duration);
    if (!hasCompleteAudio(actual, duration)) {
      throw new Error(`Incomplete audio: ${actual || 0}s for a ${duration}s episode`);
    }
    await fs.rename(temp, target);
    return actual;
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}
