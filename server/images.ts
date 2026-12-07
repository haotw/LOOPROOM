import sharp from 'sharp';

export const maxImageBytes = 4 * 1024 * 1024;
export const imageRequestLimit = 4 * Math.ceil(maxImageBytes / 3) + 4096;
const maxSourcePixels = 10_000_000;
const maxOutputSide = 2048;

function detectedMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export async function normalizeImage(data: string, mime: string) {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxImageBytes || detectedMime(bytes) !== mime) return null;

  try {
    const image = sharp(bytes, { limitInputPixels: maxSourcePixels });
    const meta = await image.metadata();
    if (meta.pages && meta.pages > 1) return null;
    const { data: normalized, info } = await image.autoOrient()
      .resize({ width: maxOutputSide, height: maxOutputSide, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 83 })
      .toBuffer({ resolveWithObject: true });
    if (normalized.byteLength > maxImageBytes) return null;
    return { bytes: normalized, width: info.width, height: info.height };
  } catch {
    return null;
  }
}
