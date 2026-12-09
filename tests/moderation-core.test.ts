import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { evaluateContent, loadModerationFiles } from '../server/moderation.ts';
import type { ModerationInput } from '../server/moderation.ts';
import type { ObjectStorage } from '../server/storage.ts';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const prefix = 'games/game/versions/version';
const source = Buffer.from('export const title = "Sample";');
const cover = Buffer.from('cover');
const image = Buffer.from('asset');
const manifest = Buffer.from(JSON.stringify({
  gameId: 'game',
  versionId: 'version',
  protocolVersion: 1,
  entry: { path: 'game.js', sha256: sha256(source) },
  cover: { path: 'cover.webp', sha256: sha256(cover) },
  assets: [{ id: 'sample', path: 'assets/sample.webp', sha256: sha256(image) }],
  canvas: { width: 320, height: 240 },
  controls: [],
}));

function fixture() {
  const files = new Map([
    [prefix + '/manifest.json', manifest],
    [prefix + '/game.js', source],
    [prefix + '/cover.webp', cover],
    [prefix + '/assets/sample.webp', image],
  ]);
  const storage: ObjectStorage = {
    async read(key) {
      const bytes = files.get(key);
      if (!bytes) throw new Error('missing file');
      return bytes;
    },
    async write() { throw new Error('read only'); },
    async remove() { throw new Error('read only'); },
  };
  return { files, storage };
}

async function input(): Promise<ModerationInput> {
  const { storage } = fixture();
  const manifestSha256 = sha256(manifest);
  return {
    versionId: 'version',
    manifestSha256,
    title: 'Title',
    description: 'Description',
    instructions: 'Instructions',
    tags: ['Puzzle'],
    files: await loadModerationFiles(storage, prefix, manifestSha256, prefix + '/cover.webp'),
  };
}

test('moderation verifies the manifest and records the exact digest of every public artifact', async () => {
  const { files } = await input();
  assert.deepEqual(files.map(file => [file.path, file.sha256]), [
    ['manifest.json', sha256(manifest)], ['game.js', sha256(source)],
    ['cover.webp', sha256(cover)], ['assets/sample.webp', sha256(image)],
  ]);
});

test('moderation refuses files that changed after the manifest was built', async () => {
  const { files, storage } = fixture();
  files.set(prefix + '/cover.webp', Buffer.from('changed'));
  await assert.rejects(loadModerationFiles(storage, prefix, sha256(manifest), prefix + '/cover.webp'), /cover\.webp/);
});

const environment = { AI_BASE_URL: 'https://provider.invalid/v1', AI_API_KEY: 'test-key', AI_MODERATION_MODEL: 'moderation-test' };

test('unconfigured and failed automatic moderation route the version to a reviewer', async () => {
  const bundle = await input();
  assert.equal((await evaluateContent(bundle, {}, async () => assert.fail('must be opted in'))).status, 'pending_review');
  assert.equal((await evaluateContent(bundle, environment, async () => new Response('', { status: 503 }))).status, 'pending_review');
});

const categories = {
  harassment: false, 'harassment/threatening': false,
  hate: false, 'hate/threatening': false,
  illicit: false, 'illicit/violent': false,
  'self-harm': false, 'self-harm/intent': false, 'self-harm/instructions': false,
  sexual: false, 'sexual/minors': false, violence: false, 'violence/graphic': false,
};

function providerResult(category?: keyof typeof categories, score = 0): Response {
  const categoryFlags = { ...categories };
  const scores = Object.fromEntries(Object.keys(categories).map(name => [name, 0]));
  if (category) {
    categoryFlags[category] = true;
    scores[category] = score;
  }
  return Response.json({
    results: [{ flagged: Boolean(category), categories: categoryFlags, category_scores: scores }],
  });
}

test('complete unflagged moderation approves and uses the existing provider to inspect images', async () => {
  const bundle = await input();
  const response = await evaluateContent(bundle, environment, async (url, options) => {
    assert.equal(url, 'https://provider.invalid/v1/moderations');
    const body = JSON.parse(String(options?.body));
    assert.equal(body.model, 'moderation-test');
    assert.match(body.input[0].text, /Instructions/);
    assert.match(body.input[0].text, /export const title/);
    assert.deepEqual(body.input.slice(1).map((part: { image_url: { url: string } }) => part.image_url.url), [
      'data:image/webp;base64,' + cover.toString('base64'), 'data:image/webp;base64,' + image.toString('base64'),
    ]);
    return providerResult();
  });
  assert.equal(response.status, 'approved');
});

test('high-confidence explicit violations are blocked and ambiguous results require review', async () => {
  const bundle = await input();
  assert.equal((await evaluateContent(bundle, environment, async () => providerResult('sexual/minors', .98))).status, 'rejected');
  assert.equal((await evaluateContent(bundle, environment, async () => providerResult('sexual/minors', .72))).status, 'pending_review');
  assert.equal((await evaluateContent(bundle, environment, async () => providerResult('violence', .98))).status, 'pending_review');
  assert.equal((await evaluateContent(bundle, environment, async () => Response.json({ results: [{ flagged: false }] }))).status, 'pending_review');
});
