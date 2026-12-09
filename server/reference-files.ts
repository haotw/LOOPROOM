import { extname } from 'node:path';
import { maxReferenceFileBytes, referenceFileFormats } from '../shared/reference-files.ts';
import type { ReferenceFile } from '../shared/reference-files.ts';

type ParsedFile = (ReferenceFile & { ok: true; sizeBytes: number }) | { ok: false; tooLarge?: boolean };

export function readReferenceFile(name: unknown, data: unknown): ParsedFile {
  if (typeof name !== 'string' || typeof data !== 'string') return { ok: false };
  const filename = name.trim();
  if (!filename || filename.length > 128 || /[/\\\x00-\x1f\x7f]/u.test(filename)) return { ok: false };

  const extension = extname(filename).slice(1).toLowerCase();
  const format = referenceFileFormats.find(candidate => candidate === extension);
  if (!format || !data) return { ok: false };
  if (data.length > 4 * Math.ceil(maxReferenceFileBytes / 3)) return { ok: false, tooLarge: true };

  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) return { ok: false };
  if (bytes.byteLength > maxReferenceFileBytes) return { ok: false, tooLarge: true };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) return { ok: false };
    if (format === 'json') JSON.parse(text);
    return { ok: true, name: filename, format, text, sizeBytes: bytes.byteLength };
  } catch {
    return { ok: false };
  }
}
