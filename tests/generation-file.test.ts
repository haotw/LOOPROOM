import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { openDatabase } from '../server/database.ts';
import { planGame } from '../server/generation/model.ts';
import { claimJob, runJob } from '../server/generation/worker.ts';
import { manifestSchema } from '../shared/protocol.ts';

async function setup(t: TestContext, mode: 'live' | 'offline' = 'live') {
  const dataDir = await mkdtemp(join(tmpdir(), 'looproom-reference-file-'));
  const app = createApp({ dataDir, mode, logger: false });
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

test('Create passes private reference text to planning, publishes a playable version, and carries the reference to a revision', async (t) => {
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
  const requests: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    requests.push(JSON.parse(String(request.body)));
    return Response.json({ choices: [{ message: { content: JSON.stringify(requests.length % 2 === 1 ? plan : game) } }] });
  });
  const db = openDatabase(dataDir);
  try {
    const job = claimJob(db, 'live', jobId);
    assert.ok(job);
    await runJob(db, dataDir, job, { endpoint: 'https://model.example.invalid', apiKey: 'fixture', model: 'fixture' });
  } finally {
    db.close();
  }
  assert.equal(requests.length, 2);
  const planning = requests[0].messages as Array<{ content: string | Array<{ type: string; text: string }> }>;
  assert.match(String(planning[0].content), /参考文件.*资料/);
  const parts = planning[1].content as Array<{ type: string; text: string }>;
  assert.deepEqual(JSON.parse(parts.at(-1)!.text), { referenceFile: { name: 'levels.csv', format: 'csv', text: rawText } });
  assert.doesNotMatch(JSON.stringify(requests[1]), /藏在文件里的私有代号/);

  const finished = await app.inject({ url: '/api/jobs/' + jobId, headers: owner });
  assert.equal(finished.json().status, 'succeeded', finished.body);
  const { versionId } = finished.json();
  const publish = await app.inject({ method: 'POST', url: '/api/versions/' + versionId + '/publish', headers: owner, payload: { confirmed: true } });
  assert.equal(publish.statusCode, 200, publish.body);
  const published = await app.inject('/api/games/' + gameId);
  assert.equal(published.statusCode, 200);
  const manifest = await app.inject(published.json().manifestUrl);
  assert.equal(manifest.statusCode, 200, manifest.body);
  assert.deepEqual(manifestSchema.parse(manifest.json()).assets, []);
  assert.doesNotMatch(manifest.body, /levels\.csv|私有代号/);
  assert.equal((await app.inject('/api/files/' + fileId)).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/files/' + fileId, headers: other })).statusCode, 404);

  const revision = await app.inject({
    method: 'POST', url: '/api/versions/' + versionId + '/revisions', headers: owner, payload: { feedback: '调整按钮位置' },
  });
  assert.equal(revision.statusCode, 202, revision.body);
  const revisionId = revision.json().id;
  assert.equal((await app.inject({ url: '/api/jobs/' + revisionId, headers: owner })).json().fileId, fileId);

  const revisionDb = openDatabase(dataDir);
  try {
    const revisionJob = claimJob(revisionDb, 'live', revisionId);
    assert.ok(revisionJob);
    await runJob(revisionDb, dataDir, revisionJob, { endpoint: 'https://model.example.invalid', apiKey: 'fixture', model: 'fixture' });
  } finally {
    revisionDb.close();
  }
  const revised = await app.inject({ url: '/api/jobs/' + revisionId, headers: owner });
  assert.equal(revised.json().status, 'succeeded', revised.body);
  const revisionPlanning = requests[2].messages as Array<{ content: string | Array<{ type: string; text: string }> }>;
  const revisionParts = revisionPlanning[1].content as Array<{ type: string; text: string }>;
  assert.deepEqual(JSON.parse(revisionParts.at(-1)!.text), { referenceFile: { name: 'levels.csv', format: 'csv', text: rawText } });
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
