import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { z } from "zod";

export const maxVideoBytes = 24 * 1024 * 1024;
const maxEncodedVideoBytes = 4 * Math.ceil(maxVideoBytes / 3);
export const videoRequestLimit = maxEncodedVideoBytes + 4096;
export const videoMimes = ["video/mp4", "video/webm", "video/quicktime"] as const;
type VideoMime = typeof videoMimes[number];

export const maxVideoDurationMs = 30_000;
const maxVideoSide = 4096;
const maxVideoPixels = 10_000_000;
const frameSide = 640;
export const maxVideoFrames = 6;
export const maxVideoFrameBytes = 1024 * 1024;
const extractionTimeoutMs = 20_000;
const probeTimeoutMs = 5_000;
const maxConcurrentExtractions = 2;
const run = promisify(execFile);
const decoderEnvironment: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C" };
if (process.platform === "win32") decoderEnvironment.SystemRoot = process.env.SystemRoot;
let activeExtractions = 0;

export class VideoDecoderError extends Error {
  readonly kind: "busy" | "unavailable" | "resource";

  constructor(kind: VideoDecoderError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

export function isVideoMime(mime: unknown): mime is VideoMime {
  return videoMimes.some(supported => mime === supported);
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const quickTimeBoxes = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "uuid", "pnot"]);

function decodeInput(data: string, mime: unknown): Buffer | null {
  if (!isVideoMime(mime) || data.length < 4 || data.length > maxEncodedVideoBytes || data.length % 4 !== 0) {
    return null;
  }

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  // Canonical Base64 requires unused bits in the last digit to be zero.
  const lastDigit = alphabet.indexOf(data[data.length - padding - 1]);
  if (lastDigit < 0 || (padding !== 0 && (lastDigit & (padding === 2 ? 15 : 3)) !== 0) ||
    /[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding))) return null;

  const bytes = Buffer.from(data, "base64");
  if (bytes.length < 8 || bytes.length > maxVideoBytes) return null;
  if (mime === "video/webm") {
    const webmDocType = Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
    if (bytes.readUInt32BE(0) !== 0x1a45dfa3 || !bytes.subarray(4, 4096).includes(webmDocType)) return null;
  } else if (!quickTimeBoxes.has(bytes.toString("ascii", 4, 8))) {
    return null;
  }
  return bytes;
}

function inputOptions(mime: VideoMime) {
  const webm = mime === "video/webm";
  return [
    "-protocol_whitelist", "file", "-format_whitelist", webm ? "matroska,webm" : "mov,mp4,m4a,3gp,3g2,mj2",
    "-probesize", "1048576", "-analyzeduration", "2000000",
    ...(webm ? ["-f", "matroska"] : ["-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"]),
  ];
}

async function decodeWith(program: "ffmpeg" | "ffprobe", args: string[], timeout: number) {
  try {
    if (timeout < 1) throw new VideoDecoderError("resource", "视频处理超时，请上传更短或分辨率较低的视频。");
    return await run(program, args, { encoding: "buffer", env: decoderEnvironment, windowsHide: true, timeout, killSignal: "SIGKILL", maxBuffer: maxVideoFrameBytes });
  } catch (failure) {
    if (failure instanceof VideoDecoderError) throw failure;
    const error = failure as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: Buffer };
    if (error.code === "ENOENT" || error.code === "EACCES" ||
        /Unknown encoder|Unrecognized option|Option .+ not found/.test(error.stderr?.toString("utf8") ?? "")) {
      throw new VideoDecoderError("unavailable", "视频解码组件不可用。请安装包含 WebP 编码器的 FFmpeg 和 FFprobe。");
    }
    if (error.killed || error.signal || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new VideoDecoderError("resource", "视频处理超出资源限制，请上传更短或分辨率较低的视频。");
    }
    return null;
  }
}

const metadata = z.object({
  format: z.object({ duration: z.string().optional(), start_time: z.string().optional() }),
  streams: z.array(z.object({
    index: z.number().int().nonnegative(),
    width: z.number().int().positive().max(maxVideoSide),
    height: z.number().int().positive().max(maxVideoSide),
    disposition: z.object({ attached_pic: z.number().int().optional() }).optional(),
  }).nullable().catch(null)),
});

const packetMetadata = z.object({
  packets: z.array(z.object({
    stream_index: z.number().int().nonnegative(),
    pts_time: z.string().optional(),
    dts_time: z.string().optional(),
    duration_time: z.string().optional(),
  })).min(1),
});

function timestampMicros(seconds: string | undefined): number | undefined {
  if (!seconds) return undefined;
  const micros = Math.round(Number(seconds) * 1_000_000);
  return Number.isSafeInteger(micros) ? micros : undefined;
}

async function probeWebmDuration(file: string, startTime: number | undefined, timeout: number) {
  // MediaRecorder commonly omits container duration. Read packet metadata to EOF
  // under the same subprocess time and output limits, without decoding the video.
  const result = await decodeWith("ffprobe", [
    "-v", "error", "-max_alloc", "67108864", ...inputOptions("video/webm"), "-i", file,
    "-show_packets", "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time", "-of", "json",
  ], timeout);
  if (!result) return null;
  const output = packetMetadata.safeParse(JSON.parse(result.stdout.toString("utf8")));
  if (!output.success) return null;

  let first = startTime ?? Infinity;
  let lastEnd = -Infinity;
  const endings = new Map<number, { last: number; previous: number | undefined; duration: number | undefined }>();
  for (const packet of output.data.packets) {
    const time = timestampMicros(packet.pts_time) ?? timestampMicros(packet.dts_time);
    if (time === undefined) return null;
    const duration = timestampMicros(packet.duration_time);
    first = Math.min(first, time);
    lastEnd = Math.max(lastEnd, time + Math.max(0, duration ?? 0));
    if (lastEnd - first > maxVideoDurationMs * 1000) return null;

    const ending = endings.get(packet.stream_index);
    if (!ending || time > ending.last) {
      endings.set(packet.stream_index, { last: time, previous: ending?.last, duration });
    } else if (time === ending.last && duration !== undefined && duration > (ending.duration ?? 0)) {
      ending.duration = duration;
    } else if (time < ending.last && (ending.previous === undefined || time > ending.previous)) {
      ending.previous = time;
    }
  }

  for (const ending of endings.values()) {
    if ((ending.duration ?? 0) <= 0 && ending.previous !== undefined) {
      lastEnd = Math.max(lastEnd, ending.last + (ending.last - ending.previous));
    }
  }
  const durationMicros = lastEnd - first;
  if (durationMicros <= 0 || durationMicros > maxVideoDurationMs * 1000) return null;
  return { durationMicros, startMicros: first };
}

async function probeVideo(file: string, mime: VideoMime, deadline: number) {
  const timeLeft = () => Math.min(probeTimeoutMs, Math.floor(deadline - performance.now()));
  const result = await decodeWith("ffprobe", [
    "-v", "error", "-max_alloc", "67108864", ...inputOptions(mime), "-i", file, "-select_streams", "v",
    "-show_entries", "format=duration,start_time:stream=index,width,height:stream_disposition=attached_pic",
    "-of", "json",
  ], timeLeft());
  if (!result) return null;

  const output = metadata.safeParse(JSON.parse(result.stdout.toString("utf8")));
  if (!output.success) return null;
  const stream = output.data.streams.find(candidate =>
    candidate !== null && !candidate.disposition?.attached_pic && candidate.width * candidate.height <= maxVideoPixels);
  if (!stream) return null;

  const { duration, start_time } = output.data.format;
  const startMicros = timestampMicros(start_time);
  let durationMicros = timestampMicros(duration);
  let zero = startMicros ?? 0;
  if (duration === undefined || duration === "N/A") {
    if (mime !== "video/webm") return null;
    const timeline = await probeWebmDuration(file, startMicros, timeLeft());
    if (!timeline) return null;
    durationMicros = timeline.durationMicros;
    zero = timeline.startMicros;
  }
  if (durationMicros === undefined || durationMicros <= 0 || durationMicros > maxVideoDurationMs * 1000) return null;
  return { durationMs: Math.max(1, Math.round(durationMicros / 1000)), startTime: zero / 1_000_000, index: stream.index };
}

async function decodeFrame(file: string, mime: VideoMime, stream: number, atMs: number, timeout: number) {
  return decodeWith("ffmpeg", [
    "-nostdin", "-hide_banner", "-nostats", "-v", "info", "-max_alloc", "67108864", "-filter_threads", "1",
    "-xerror", "-copyts", "-ss", (atMs / 1000).toFixed(3), "-threads", "1", "-max_pixels", String(maxVideoPixels),
    ...inputOptions(mime), "-i", file, "-map", "0:" + stream, "-an", "-sn", "-dn", "-frames:v", "1",
    "-vf", "scale=w='min(" + frameSide + ",iw)':h='min(" + frameSide + ",ih)':force_original_aspect_ratio=decrease,setsar=1,showinfo",
    "-threads", "1", "-c:v", "libwebp", "-quality", "80", "-f", "image2pipe", "pipe:1",
  ], timeout);
}

export type VideoFrame = { atMs: number; bytes: Buffer };
export type ExtractedVideo = { durationMs: number; frames: VideoFrame[] };

export async function extractVideoFrames(data: string, mime: string): Promise<ExtractedVideo | null> {
  if (!isVideoMime(mime)) return null;
  if (activeExtractions >= maxConcurrentExtractions) {
    throw new VideoDecoderError("busy", "视频处理请求过多，请稍后重试。");
  }
  const bytes = decodeInput(data, mime);
  if (!bytes) return null;
  activeExtractions += 1;

  let dir: string | undefined;
  try {
    const deadline = performance.now() + extractionTimeoutMs;
    dir = await mkdtemp(join(tmpdir(), "looproom-video-"));
    const file = join(dir, "input.video");
    await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    const probe = await probeVideo(file, mime, deadline);
    if (!probe) return null;

    const { durationMs, startTime, index } = probe;
    const samples = Math.min(maxVideoFrames, Math.ceil(durationMs / 1000));
    const frames: VideoFrame[] = [];
    for (let sample = 0; sample < samples; sample += 1) {
      const targetMs = Math.floor(sample * durationMs / samples);
      const result = await decodeFrame(file, mime, index, targetMs, Math.floor(deadline - performance.now()));
      if (!result) return null;
      if (result.stdout.length === 0) continue;
      const pts = /Parsed_showinfo_[^\n]*\bpts_time:([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(result.stderr.toString("utf8"));
      const atMs = pts ? Math.max(0, Math.min(durationMs - 1, Math.round((Number(pts[1]) - startTime) * 1000))) : targetMs;
      if (frames.length === 0 || atMs > frames[frames.length - 1].atMs) frames.push({ atMs, bytes: result.stdout });
    }
    return frames.length > 0 ? { durationMs, frames } : null;
  } catch (error) {
    if (error instanceof VideoDecoderError) throw error;
    throw new VideoDecoderError("resource", "视频暂时无法处理，请稍后重试。");
  } finally {
    try {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      throw new VideoDecoderError("resource", "视频临时文件无法清理，请稍后重试。");
    } finally {
      activeExtractions -= 1;
    }
  }
}
