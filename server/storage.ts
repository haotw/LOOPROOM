import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const segment = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i;
const windowsDeviceName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function validPath(path: string): boolean {
  return path.length <= 512 && path.split('/').every((part) =>
    part.length <= 120 && segment.test(part) && !windowsDeviceName.test(part));
}

function objectPath(dataDir: string, key: string): string {
  if (!validPath(key)) throw new RangeError('Invalid object key');
  return resolve(dataDir, 'objects', key);
}

export function readObject(dataDir: string, key: string): Promise<Buffer> {
  return readFile(objectPath(dataDir, key));
}

export async function writeObject(dataDir: string, key: string, bytes: Uint8Array): Promise<void> {
  const target = objectPath(dataDir, key);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
}

export function removeObject(dataDir: string, key: string): Promise<void> {
  return unlink(objectPath(dataDir, key));
}
