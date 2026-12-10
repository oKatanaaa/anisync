import fs from 'node:fs/promises';
import { run, ffprobeJson } from './ffmpeg.js';

/**
 * Seconds of audio in an ffprobe payload.
 *
 * Matroska routinely omits the per-stream duration, and `Number(undefined)` is
 * NaN — reading a missing tag as a length is what made healthy dub tracks look
 * like "Incomplete audio: 0s". When the stream tag is missing we fall back to
 * the container duration, but only for an audio-only file (the encode temp file
 * and the published .m4a are both exactly that): in a file that also carries
 * video the format duration is the *video* length and would vouch for audio
 * that is not there. Anything else returns 0.
 *
 * This measures, it does not judge: the length is reported for display, never
 * compared against the episode. An alternate track is a different edit of the
 * same episode and is allowed to be shorter.
 *
 * `nb_frames / sample_rate` is deliberately not used: it needs a per-codec
 * frame size (1024 samples for AAC) to mean anything, and a wrong constant here
 * would turn a short file into a plausible-looking length.
 */
export function measuredAudioDuration(info) {
  const streams = info?.streams || [];
  const stream = streams.find((s) => s.codec_type === 'audio');
  const positive = (value) => {
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  };
  const tagged = positive(stream?.duration);
  if (tagged) return tagged;
  const audioOnly = streams.length > 0 && streams.every((s) => s.codec_type === 'audio');
  return audioOnly ? positive(info?.format?.duration) : 0;
}

/**
 * Encode one audio stream to a published AAC rendition; progress keeps the
 * stall watchdog alive.
 *
 * Publishing is unconditional: if ffmpeg reported success the file is served as
 * it came out, however long it is. A shorter-than-the-episode track is a normal
 * dub, and the player is the wrong place to discover a genuine truncation.
 */
export async function encodeAudio({ input, stream, target, onStdout, stallMs = 120_000 }) {
  const temp = `${target}.partial.mp4`;
  try {
    const { code, stderr } = await run('ffmpeg', [
      '-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', input,
      '-map', stream, '-ac', '2', '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', temp,
    ], { stallMs, maxRuntimeMs: 6 * 3600_000, onStdout });
    if (code !== 0) throw new Error(`Audio encoding failed: ${stderr.slice(-600)}`);
    const actual = measuredAudioDuration(await ffprobeJson(temp));
    await fs.rename(temp, target);
    return actual;
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}
