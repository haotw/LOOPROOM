import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { planGame } from '../server/generation/model.ts';
import { claimJob, runJob } from '../server/generation/worker.ts';
import { manifestSchema } from '../shared/protocol.ts';
import { art, chatModelOutput, feel, modelRequestRole, specialistModelReply, ui, type ModelRole } from './fixtures/model-roles.ts';

async function setup(t: TestContext, mode: 'live' | 'offline' = 'live') {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-reference-file-'));
  const app = createApp({ dataDir, mode, logger: false, moderateContent: async () => ({ status: 'approved', reason: '测试审核通过' }) });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, dataDir };
}

async function register(app: ReturnType<typeof createApp>, email: string) {
  const result = await app.inject({ method: 'POST', url: '/api/register', payload: { email, password: 'test-password-123' } });
  assert.equal(result.statusCode, 201, result.body);
  const cookies = result.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)?.split(';')[0];
  assert.ok(cookie);
  return { cookie };
}

function encode(data: string | Buffer) {
  return Buffer.from(data).toString('base64');
}

test('accepts only bounded UTF-8 reference files and protects metadata by ownership', async (t) => {
  const { app } = await setup(t);
  const owner = await register(app, 'file-owner@example.invalid');
  const other = await register(app, 'file-other@example.invalid');
  const upload = (name: string, data: string, headers?: { cookie: string }) =>
    app.inject({ method: 'POST', url: '/api/files', headers, payload: { name, data } });
  const text = '胜利规则：收齐三枚星星';
  assert.equal((await upload('notes.txt', encode(text))).statusCode, 401);
  const initial = await upload('rules.MD', encode(text), owner);
  assert.equal(initial.statusCode, 201, initial.body);
  const meta = initial.json();
  assert.deepEqual(meta, { id: meta.id, name: 'rules.MD', format: 'md', sizeBytes: Buffer.byteLength(text) });
  const url = '/api/files/' + meta.id;
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await app.inject({ url, headers: other })).statusCode, 404);
  const owned = await app.inject({ url, headers: owner });
  assert.deepEqual(owned.json(), meta);
  assert.equal(owned.headers['cache-control'], 'private, no-store');

  for (const [name, data] of [
    ['rules.exe', encode(text)], ['rules.txt', '<<invalid>>'],
    ['rules.json', encode('{oops')], ['rules.txt', encode('  ')],
    ['rules.txt', encode(Buffer.from([0xC3, 0x28]))], ['rules.md', encode('line\u0000line')],
    ['../rules.txt', encode(text)],
  ]) assert.equal((await upload(name, data, owner)).statusCode, 400, name);
  assert.equal((await upload('large.txt', encode('界'.repeat(6000)), owner)).statusCode, 413);
  for (const [name, data] of [['rules.json', '{"stars":3}'], ['rules.csv', 'name,points\nStar,3'], ['rules.txt', text]]) {
    const result = await upload(name, encode(data), owner);
    assert.equal(result.statusCode, 201, result.body);
    assert.equal(result.json().format, name.split('.').at(-1));
  }
  for (let index = 4; index < 20; index += 1) {
    assert.equal((await upload('more.txt', encode(text), owner)).statusCode, 201);
  }
  assert.equal((await upload('quota.txt', encode(text), owner)).statusCode, 429);
});

test('Responses carries reference content as a separate text item', async (t) => {
  const referenceFile = { name: 'brief.md', format: 'md' as const, text: '# Rules\nUse a two-turn timer.' };
  const plan = { mechanics: '回合倒计时', controls: '空格', objective: '完成两轮', assetUse: '', previewCheck: '推进两个回合' };
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    assert.match(body.instructions, /参考文件.*资料/);
    assert.deepEqual(body.input[0].content[1], { type: 'input_text', text: JSON.stringify({ referenceFile }) });
    assert.doesNotMatch(body.input[0].content.at(-1).text, /two-turn/);
    return Response.json({ output_text: JSON.stringify(plan) });
  });

  assert.deepEqual(await planGame('live', {
    endpoint: 'https://model.example.invalid', apiKey: 'fixture', model: 'fixture', wireApi: 'responses',
  }, '做一个回合制游戏', [], 1, undefined, undefined, referenceFile), plan);
});

test('a pre-art checkpoint supplies the authorized private file during resume and revision', async (t) => {
  const { app, dataDir } = await setup(t);
  const owner = await register(app, 'creator@example.invalid');
  const other = await register(app, 'different@example.invalid');
  const rawText = 'stage,key\n藏在文件里的私有代号,Space';
  const file = await app.inject({
    method: 'POST', url: '/api/files', headers: owner, payload: { name: 'levels.csv', data: encode(rawText) },
  });
  assert.equal(file.statusCode, 201, file.body);
  const { id: fileId } = file.json();
  const open = (input: object, headers = owner) => app.inject({
    method: 'POST', url: '/api/jobs', headers, payload: { prompt: '做一个按键过关游戏', assetIds: [], requestId: 'reference-file-test', ...input },
  });
  assert.equal((await open({ fileId }, other)).statusCode, 400);
  const submission = await open({ fileId });
  assert.equal(submission.statusCode, 202, submission.body);
  const { id: jobId, gameId } = submission.json();
  assert.deepEqual((await open({ fileId })).json(), submission.json());
  assert.equal((await open({})).statusCode, 409);
  assert.equal((await app.inject({ url: '/api/jobs/' + jobId, headers: owner })).json().fileId, fileId);
  assert.equal((await app.inject({ url: '/api/mine', headers: owner })).json().games[0].fileId, fileId);

  const plan = {
    mechanics: '按空格通过关卡', controls: '空格', objective: '过关', assetUse: '',
    previewCheck: '按空格确认胜利',
    playtest: { seed: 123, actions: [{ keys: ['Space'], frames: 1 }], expected: 'won' },
  };
  const game = {
    title: '按键过关', description: '按空格过关', instructions: '按空格键', tags: ['街机'],
    controls: [{ key: 'Space', label: '过关' }], width: 480, height: 270,
    source: 'function init(){return JSON.stringify({status:"playing",draw:[]})}function tick(input){return JSON.stringify({status:input.keys.includes("Space")?"won":"playing",draw:[]})}',
  };
  const checkpointDb = openDatabase(dataDir);
  try {
    checkpointDb.prepare('UPDATE generation_jobs SET plan_json = ?, specialists_json = ? WHERE id = ?')
      .run(JSON.stringify(plan), JSON.stringify({ feel, ui }), jobId);
  } finally {
    checkpointDb.close();
  }
  type ModelPart = { type: string; text: string };
  const requests: Array<{ role: ModelRole; instructions: string; input: string | ModelPart[] }> = [];
  let interruptArt = true;
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    const role = modelRequestRole(request);
    const { messages } = JSON.parse(String(request.body));
    const input = messages[1].content;
    requests.push({ role, instructions: messages[0].content, input });
    if (role === 'plan') return chatModelOutput(plan);
    if (role === 'code') return chatModelOutput(game);
    if (role === 'art' && interruptArt) {
      interruptArt = false;
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error('fixture interrupted the model body')); },
      }));
    }
    return specialistModelReply(role)!;
  });
  async function generate(id: string) {
    const db = openDatabase(dataDir);
    try {
      const job = claimJob(db, 'live', id);
      assert.ok(job);
      await runJob(db, dataDir, job, { endpoint: 'https://model.example.invalid', apiKey: 'fixture', model: 'fixture' });
    } finally {
      db.close();
    }
    const result = await app.inject({ url: '/api/jobs/' + id, headers: owner });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<{ status: string; fileId: string; versionId: string | null; canRetry: boolean }>();
  }

  const failed = await generate(jobId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fileId, fileId);
  assert.equal(failed.versionId, null);
  assert.equal(failed.canRetry, true);
  assert.deepEqual(requests.map(request => request.role), ['art']);
  const retry = await app.inject({ method: 'POST', url: '/api/jobs/' + jobId + '/retry', headers: owner });
  assert.equal(retry.statusCode, 202, retry.body);
  assert.deepEqual(retry.json(), { id: jobId, gameId, status: 'pending' });
  const finished = await generate(jobId);
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished));
  assert.equal(finished.fileId, fileId);
  assert.deepEqual(requests.slice(1).map(request => request.role), ['art', 'code', 'review']);

  const { versionId } = finished;
  assert.ok(versionId);
  const draft = await app.inject({ url: '/api/versions/' + versionId, headers: owner });
  assert.equal(draft.statusCode, 200, draft.body);
  const { manifestUrl, manifestSha256 } = draft.json<{ manifestUrl: string; manifestSha256: string }>();
  assert.equal((await app.inject(manifestUrl)).statusCode, 404);
  const publish = await app.inject({ method: 'POST', url: '/api/versions/' + versionId + '/publish', headers: owner, payload: { confirmed: true } });
  assert.equal(publish.statusCode, 200, publish.body);
  const published = await app.inject('/api/games/' + gameId);
  assert.equal(published.statusCode, 200);
  assert.equal(published.json().manifestUrl, manifestUrl);
  assert.equal(published.json().manifestSha256, manifestSha256);
  const publicManifest = await app.inject(manifestUrl);
  assert.equal(publicManifest.statusCode, 200, publicManifest.body);
  assert.equal(createHash('sha256').update(publicManifest.rawPayload).digest('hex'), manifestSha256);
  const manifest = manifestSchema.parse(publicManifest.json());
  assert.deepEqual(manifest.assets, []);
  const publicEntry = await app.inject(manifestUrl.replace(/manifest\.json$/, manifest.entry.path));
  assert.equal(publicEntry.statusCode, 200, publicEntry.body);
  assert.equal(createHash('sha256').update(publicEntry.rawPayload).digest('hex'), manifest.entry.sha256);
  assert.equal(publicEntry.body, game.source);
  for (const response of [published, publicManifest, publicEntry]) {
    assert.doesNotMatch(response.body, /levels\.csv|私有代号|fileId/);
  }
  assert.equal((await app.inject(manifestUrl.replace(/manifest\.json$/, 'levels.csv'))).statusCode, 404);
  assert.equal((await app.inject('/api/files/' + fileId)).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/files/' + fileId, headers: other })).statusCode, 404);

  const revision = await app.inject({
    method: 'POST', url: '/api/versions/' + versionId + '/revisions', headers: owner, payload: { feedback: '调整按钮位置' },
  });
  assert.equal(revision.statusCode, 202, revision.body);
  const revisionId = revision.json().id;
  assert.equal((await app.inject({ url: '/api/jobs/' + revisionId, headers: owner })).json().fileId, fileId);

  const revised = await generate(revisionId);
  assert.equal(revised.status, 'succeeded', JSON.stringify(revised));
  assert.equal(revised.fileId, fileId);
  assert.ok(revised.versionId);
  assert.notEqual(revised.versionId, versionId);
  assert.equal((await app.inject('/api/games/' + gameId)).json().versionId, versionId);
  const revisionRequests = requests.slice(4);
  assert.equal(revisionRequests[0].role, 'plan');
  assert.deepEqual(revisionRequests.slice(1, 4).map(request => request.role).sort(), ['art', 'feel', 'ui']);
  assert.deepEqual(revisionRequests.slice(4).map(request => request.role), ['code', 'review']);

  const expectedReference = { referenceFile: { name: 'levels.csv', format: 'csv', text: rawText } };
  for (const request of requests) {
    const { role, instructions, input } = request;
    if (role === 'plan' || role === 'art') {
      assert.match(instructions, role === 'plan' ? /参考文件.*资料/ : /文本文件.*设计数据/);
      assert.ok(Array.isArray(input));
      assert.deepEqual(JSON.parse(input.at(-1)!.text), expectedReference);
      continue;
    }
    assert.doesNotMatch(JSON.stringify(request), /referenceFile|levels\.csv|私有代号/);
    const context = JSON.parse(typeof input === 'string' ? input : input[0].text);
    assert.deepEqual(context.plan, plan);
    if (role === 'code' || role === 'review') {
      assert.deepEqual(context.specialists, { feel, ui, art });
    }
    if (role === 'review') assert.match(JSON.stringify(context.evidence), /core-playtest/);
  }
  const revisionPlanning = revisionRequests[0].input as ModelPart[];
  const revisionBrief = JSON.parse(revisionPlanning[0].text).revision;
  assert.equal(revisionBrief.baseVersionId, versionId);
  assert.equal(revisionBrief.feedback, '调整按钮位置');
  assert.equal(revisionBrief.source, undefined);
  const revisionCoding = JSON.parse(String(revisionRequests[4].input)).revision;
  assert.equal(revisionCoding.source, game.source);
});

test('offline mode gives an actionable rejection for reference files', async (t) => {
  const { app } = await setup(t, 'offline');
  const owner = await register(app, 'offline@example.invalid');
  const upload = await app.inject({
    method: 'POST', url: '/api/files', headers: owner, payload: { name: 'rules.txt', data: encode('rules') },
  });
  assert.equal(upload.statusCode, 400, upload.body);
  assert.match(upload.json().error, /参考文件.*真实模型/);
  const submit = await app.inject({
    method: 'POST', url: '/api/jobs', headers: owner, payload: { prompt: 'Idea', assetIds: [], fileId: 'some-file-id' },
  });
  assert.equal(submit.statusCode, 400, submit.body);
  assert.match(submit.json().error, /参考文件.*真实模型/);
});
