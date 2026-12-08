import { MAX_ASSET_BYTES, MAX_GAME_BYTES, MAX_MANIFEST_BYTES, manifestSchema, sha256Schema } from '../../shared/protocol.ts';
import type { GameManifest } from '../../shared/protocol.ts';

export interface LoadedGame {
  manifest: GameManifest;
  source: string;
  images: Map<string, ImageBitmap>;
}

export function getManifestUrl(value: string, origin: string, expectedVersion?: string): URL {
  const url = new URL(value, origin);
  const version = /^\/api\/objects\/([A-Za-z0-9][A-Za-z0-9_-]{0,95})\/manifest\.json$/.exec(url.pathname)?.[1];
  if (url.origin !== origin || url.username || url.password || url.search || url.hash || !version || (expectedVersion && expectedVersion !== version)) {
    throw new Error('Invalid game manifest address.');
  }
  return url;
}

export async function fetchObject(
  url: URL, digest: string, maxBytes: number, signal: AbortSignal, request: typeof fetch = fetch,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!sha256Schema.safeParse(digest).success) throw new Error('Invalid object digest.');
  const response = await request(url, { signal, credentials: 'same-origin', redirect: 'error' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not read game object (HTTP ${response.status}).`);
  }
  const limitMessage = 'A game object exceeds its size limit.';
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body.cancel();
    throw new Error(limitMessage);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error(limitMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const encoded = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (digest !== encoded) throw new Error('A game object does not match its digest.');
  return bytes;
}

interface Size { width: number; height: number }
const MAX_BITMAP_SIDE = 2048;

// Size-check the actual still image bitstream before invoking the native decoder.
export function webpSize(bytes: Uint8Array): Size {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const u24 = (offset: number) => bytes[offset] + 256 * bytes[offset + 1] + 65536 * bytes[offset + 2];
  const malformed = () => new Error('Invalid or unsupported WebP game image.');
  if (bytes.length < 20 || tag(0) !== 'RIFF' || tag(8) !== 'WEBP' || view.getUint32(4, true) + 8 !== bytes.length) throw malformed();

  let canvas: Size | undefined;
  let image: Size | undefined;
  let chunks = 0;
  for (let cursor = 12; cursor < bytes.length;) {
    if (cursor + 8 > bytes.length || ++chunks > 32) throw malformed();
    const kind = tag(cursor);
    const size = view.getUint32(cursor + 4, true);
    const start = cursor + 8;
    cursor = start + size + size % 2;
    if (cursor > bytes.length) throw malformed();
    if (kind === 'ANIM' || kind === 'ANMF') throw malformed();
    if (kind === 'VP8X') {
      if (chunks !== 1 || size !== 10 || (bytes[start] & 2)) throw malformed();
      canvas = { width: 1 + u24(start + 4), height: 1 + u24(start + 7) };
    } else if (kind === 'VP8 ') {
      if (image || size < 10 || bytes[start] & 1 || u24(start + 3) !== 0x2a019d) throw malformed();
      image = { width: view.getUint16(start + 6, true) & 0x3fff, height: view.getUint16(start + 8, true) & 0x3fff };
    } else if (kind === 'VP8L') {
      if (image || size < 5 || bytes[start] !== 0x2f) throw malformed();
      const packed = view.getUint32(start + 1, true);
      image = { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
    }
  }
  if (!image || (canvas && (image.width !== canvas.width || image.height !== canvas.height))) throw malformed();
  if (image.width < 1 || image.height < 1 || image.width > MAX_BITMAP_SIDE || image.height > MAX_BITMAP_SIDE) {
    throw new Error('Game image dimensions exceed the supported limit.');
  }
  return image;
}

export async function loadGame(
  manifestUrl: string, manifestSha256: string, expectedVersion: string | undefined, signal: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
): Promise<LoadedGame> {
  const url = getManifestUrl(manifestUrl, location.origin, expectedVersion);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const manifestBytes = await fetchObject(url, manifestSha256, MAX_MANIFEST_BYTES, signal);
  const result = manifestSchema.safeParse(JSON.parse(decoder.decode(manifestBytes)));
  if (!result.success) throw new Error('This game manifest uses an invalid or unsupported protocol.');
  const manifest = result.data;
  getManifestUrl(url.href, location.origin, manifest.versionId);

  const group = new AbortController();
  const downloadSignal = group.signal;
  const cancelDownloads = () => group.abort(signal.reason);
  signal.addEventListener('abort', cancelDownloads, { once: true });
  if (signal.aborted) cancelDownloads();
  const images = new Map<string, ImageBitmap>();
  const total = 2 + manifest.assets.length;
  let completed = 0;
  const reportFile = () => onProgress?.(++completed, total);

  try {
    downloadSignal.throwIfAborted();
    reportFile();
    const entry = fetchObject(new URL(manifest.entry.path, url), manifest.entry.sha256, MAX_GAME_BYTES, downloadSignal)
      .then((bytes) => {
        downloadSignal.throwIfAborted();
        const source = decoder.decode(bytes);
        reportFile();
        return source;
      });
    const assets = manifest.assets.map(async (asset) => {
      const bytes = await fetchObject(new URL(asset.path, url), asset.sha256, MAX_ASSET_BYTES, downloadSignal);
      downloadSignal.throwIfAborted();
      const dimensions = webpSize(bytes);
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }));
      if (downloadSignal.aborted || dimensions.width !== image.width || dimensions.height !== image.height) {
        image.close();
        downloadSignal.throwIfAborted();
        throw new Error('Decoded game image does not match its declared dimensions.');
      }
      images.set(asset.id, image);
      reportFile();
    });
    const [source] = await Promise.all([entry, ...assets]);
    downloadSignal.throwIfAborted();
    return { manifest, source, images };
  } catch (error) {
    group.abort();
    images.forEach((image) => image.close());
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelDownloads);
  }
}
