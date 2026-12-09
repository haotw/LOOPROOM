import { createHash } from 'node:crypto';
import { z } from 'zod';
import { manifestSchema, MAX_ASSET_BYTES, MAX_GAME_BYTES, MAX_MANIFEST_BYTES } from '../shared/protocol.ts';
import type { ObjectStorage } from './storage.ts';

type ModerationFile = { path: string; sha256: string; bytes: Buffer };
export type ModerationInput = {
  versionId: string;
  manifestSha256: string;
  title: string;
  description: string;
  instructions: string;
  tags: string[];
  files: ModerationFile[];
};
export type ModerationResult = { status: 'approved' | 'pending_review' | 'rejected'; reason: string };
export type ModerateContent = (input: ModerationInput) => Promise<ModerationResult>;

async function readVerifiedFile(
  storage: Pick<ObjectStorage, 'read'>, prefix: string, file: { path: string; sha256: string }, maxBytes: number,
): Promise<ModerationFile> {
  const bytes = await storage.read(`${prefix}/${file.path}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (!bytes.length || bytes.length > maxBytes || sha256 !== file.sha256) {
    throw new Error(`审核文件校验失败（${file.path}）。`);
  }
  return { path: file.path, sha256, bytes };
}

export async function loadModerationFiles(
  storage: Pick<ObjectStorage, 'read'>, objectPrefix: string, manifestSha256: string, coverKey: string,
): Promise<ModerationInput['files']> {
  const manifestFile = await readVerifiedFile(
    storage, objectPrefix, { path: 'manifest.json', sha256: manifestSha256 }, MAX_MANIFEST_BYTES,
  );
  const manifest = manifestSchema.parse(JSON.parse(manifestFile.bytes.toString('utf8')));
  if (objectPrefix !== `games/${manifest.gameId}/versions/${manifest.versionId}` ||
      coverKey !== `${objectPrefix}/${manifest.cover.path}`) {
    throw new Error('审核文件与版本信息不匹配。');
  }
  const [entry, cover, ...assets] = await Promise.all([
    readVerifiedFile(storage, objectPrefix, manifest.entry, MAX_GAME_BYTES),
    ...[manifest.cover, ...manifest.assets].map(file => readVerifiedFile(storage, objectPrefix, file, MAX_ASSET_BYTES)),
  ]);
  return [manifestFile, entry, cover, ...assets];
}

const requiredCategories = [
  'harassment', 'harassment/threatening', 'hate', 'hate/threatening', 'illicit', 'illicit/violent',
  'self-harm', 'self-harm/intent', 'self-harm/instructions', 'sexual', 'sexual/minors', 'violence', 'violence/graphic',
];
const rejectedCategories = [
  ['sexual/minors', '涉及未成年人的性内容'],
  ['sexual', '露骨性内容'],
  ['hate/threatening', '仇恨威胁'],
  ['harassment/threatening', '骚扰威胁'],
  ['illicit/violent', '暴力违法指导'],
  ['self-harm/instructions', '自残指导'],
  ['violence/graphic', '血腥暴力内容'],
];
const providerResponse = z.object({
  results: z.array(z.object({
    flagged: z.boolean(),
    categories: z.record(z.string(), z.boolean()),
    category_scores: z.record(z.string(), z.number().min(0).max(1)),
  })).length(1),
});
const autoRejectScore = 0.90;
const manualReviewScore = 0.40;
const maxProviderTextBytes = 80 * 1024;
const maxProviderImageBytes = 12 * 1024 * 1024;
const reviewUnavailable: ModerationResult = { status: 'pending_review', reason: '自动审核未能完成，等待人工复核。' };
const reviewUncertain: ModerationResult = { status: 'pending_review', reason: '自动审核发现疑似违规内容，等待人工复核。' };

export async function evaluateContent(
  input: ModerationInput,
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
): Promise<ModerationResult> {
  const model = env.AI_MODERATION_MODEL?.trim();
  const key = env[env.AI_API_KEY_ENV?.trim() || 'AI_API_KEY'];
  if (!model || !key) return reviewUnavailable;

  const source = input.files.find(file => file.path === 'game.js');
  const manifest = input.files.find(file => file.path === 'manifest.json');
  const images = input.files.filter(file => file.path.endsWith('.webp'));
  if (!source || !manifest || !images.length) return reviewUnavailable;
  const content = JSON.stringify({
    title: input.title,
    description: input.description,
    instructions: input.instructions,
    tags: input.tags,
    manifest: manifest.bytes.toString('utf8'),
    source: source.bytes.toString('utf8'),
  });
  const imageBytes = images.reduce((total, file) => total + file.bytes.length, 0);
  if (Buffer.byteLength(content) > maxProviderTextBytes || imageBytes > maxProviderImageBytes) {
    return { status: 'pending_review', reason: '版本产物超出自动审核大小限制，等待人工复核。' };
  }

  try {
    const endpoint = (env.AI_BASE_URL ?? 'https://api.openai.com/v1').trim().replace(/\/+$/, '') + '/moderations';
    const response = await request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      redirect: 'error',
      body: JSON.stringify({ model, input: [
        { type: 'text', text: content },
        ...images.map(file => ({
          type: 'image_url', image_url: { url: 'data:image/webp;base64,' + file.bytes.toString('base64') },
        })),
      ] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return reviewUnavailable;
    const parsed = providerResponse.safeParse(await response.json());
    if (!parsed.success) return reviewUnavailable;
    const { flagged, categories, category_scores: scores } = parsed.data.results[0];
    if (requiredCategories.some(category => !Object.hasOwn(categories, category) || !Object.hasOwn(scores, category))) {
      return reviewUnavailable;
    }
    const violation = rejectedCategories.find(([category]) => categories[category] && scores[category] >= autoRejectScore);
    if (flagged && violation) return { status: 'rejected', reason: `自动审核拒绝（${violation[1]}）。` };
    if (flagged || Object.values(categories).some(Boolean) || Object.values(scores).some(score => score >= manualReviewScore)) {
      return reviewUncertain;
    }
    return { status: 'approved', reason: '自动审核通过。' };
  } catch {
    return reviewUnavailable;
  }
}
