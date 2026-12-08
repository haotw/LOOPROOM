import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import sharp from "sharp";
import { VideoDecoderError, extractVideoFrames, isVideoMime, maxVideoBytes, videoRequestLimit } from "../server/videos.ts";

const run = promisify(execFile);
const hasDecoder = ["ffmpeg", "ffprobe"].every(program =>
  spawnSync(program, ["-version"], { windowsHide: true, timeout: 5000 }).status === 0);
const decoderCase = { skip: hasDecoder ? false : "FFmpeg and FFprobe are required for synthetic video tests." };

async function fixture(t: TestContext, file: string, args: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "looproom-video-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, file);
  await run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-filter_threads", "1",
    ...args, "-threads", "1", path], { timeout: 15_000, windowsHide: true });
  return readFile(path);
}

test("checks video media type and canonical base64 before spawning a decoder", async () => {
  assert.equal(maxVideoBytes, 24 * 1024 * 1024);
  assert.ok(videoRequestLimit > Math.ceil(maxVideoBytes / 3) * 4);
  assert.ok(isVideoMime("video/mp4") && isVideoMime("video/webm") && isVideoMime("video/quicktime"));
  assert.ok(!isVideoMime("video/avi") && !isVideoMime(undefined));
  for (const input of ["", "dGVzdA", "dGVzdA== ", "dGVzdB==", "e30=", "A".repeat(Math.ceil(maxVideoBytes / 3) * 4 + 4)]) {
    assert.equal(await extractVideoFrames(input, "video/mp4"), null);
  }
});

test("extracts ordered WebP frames from video with bounded image sizes", decoderCase, async t => {
  const input = await fixture(t, "motion.mp4", [
    "-f", "lavfi", "-i", "testsrc2=s=768x432:r=12:d=2.5", "-c:v", "libx264", "-preset", "ultrafast",
  ]);
  const result = await extractVideoFrames(input.toString("base64"), "video/mp4");
  assert.ok(result);
  assert.equal(result.durationMs, 2500);
  assert.ok(result.frames.length >= 2 && result.frames.length <= 6);
  let prior = -1;
  for (const frame of result.frames) {
    assert.ok(frame.atMs > prior && frame.atMs < result.durationMs);
    const image = await sharp(frame.bytes).metadata();
    assert.equal(image.format, "webp");
    assert.ok(image.width <= 640 && image.height <= 640);
    prior = frame.atMs;
  }
  assert.notDeepEqual(result.frames[0].bytes, result.frames.at(-1)?.bytes);
  assert.equal(await extractVideoFrames(input.toString("base64"), "video/webm"), null);
});

test("accepts MOV and WebM and keeps their output within the same contract", decoderCase, async t => {
  const mov = await fixture(t, "reference.mov", [
    "-f", "lavfi", "-i", "color=c=blue:s=128x72:r=8:d=1", "-c:v", "mpeg4",
  ]);
  const webm = await fixture(t, "reference.webm", [
    "-f", "lavfi", "-i", "color=c=green:s=128x72:r=8:d=1", "-c:v", "libvpx",
  ]);
  for (const [input, mime] of [[mov, "video/quicktime"], [webm, "video/webm"]] as const) {
    const result = await extractVideoFrames(input.toString("base64"), mime);
    assert.ok(result && result.durationMs === 1000 && result.frames.length === 1);
    assert.equal((await sharp(result.frames[0].bytes).metadata()).format, "webp");
  }
});

test("rejects malformed, audio-only and over-duration input", decoderCase, async t => {
  const malformed = Buffer.from("000000206674797069736f6d00000000", "hex");
  assert.equal(await extractVideoFrames(malformed.toString("base64"), "video/mp4"), null);
  const audioOnly = await fixture(t, "audio.mp4", ["-f", "lavfi", "-i", "sine=d=1", "-c:a", "aac"]);
  assert.equal(await extractVideoFrames(audioOnly.toString("base64"), "video/mp4"), null);
  const long = await fixture(t, "long.mp4", ["-f", "lavfi", "-i", "color=s=32x32:r=1:d=31", "-c:v", "libx264"]);
  assert.equal(await extractVideoFrames(long.toString("base64"), "video/mp4"), null);
});

test("rejects another concurrently submitted clip while two extractions are active", decoderCase, async t => {
  const bytes = await fixture(t, "parallel.mp4", [
    "-f", "lavfi", "-i", "color=c=red:s=48x48:r=8:d=1", "-c:v", "libx264",
  ]);
  const data = bytes.toString("base64");
  const started = Promise.all([extractVideoFrames(data, "video/mp4"), extractVideoFrames(data, "video/mp4")]);
  await assert.rejects(extractVideoFrames(data, "video/mp4"), error => error instanceof VideoDecoderError && error.kind === "busy");
  assert.ok((await started).every(Boolean));
  assert.ok(await extractVideoFrames(data, "video/mp4"));
});

test("reads streaming WebM without container duration and enforces the 30-second limit", decoderCase, async t => {
  const streaming = (seconds: number) => [
    "-f", "lavfi", "-i", "testsrc2=s=96x64:r=8:d=" + seconds, "-c:v", "libvpx", "-live", "1",
  ];
  const short = await fixture(t, "short-live.webm", streaming(2.5));
  const result = await extractVideoFrames(short.toString("base64"), "video/webm");
  assert.ok(result);
  assert.equal(result.durationMs, 2500);
  assert.ok(result.frames.length >= 2 && result.frames.every(frame => frame.atMs < result.durationMs));
  const exactLimit = await fixture(t, "limit-live.webm", streaming(30));
  assert.equal((await extractVideoFrames(exactLimit.toString("base64"), "video/webm"))?.durationMs, 30_000);
  const tooLong = await fixture(t, "long-live.webm", streaming(30.125));
  assert.equal(await extractVideoFrames(tooLong.toString("base64"), "video/webm"), null);
});
