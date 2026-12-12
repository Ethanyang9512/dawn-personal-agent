import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { incoming, loopbackWeChat, owner, until } from './fixtures/wechat.mjs';
import { desktopPodcastSlot, podcastProject } from '../bridge/lib/podcast-slot.mjs';
import { runPodcastStep } from '../bridge/lib/podcast-host.mjs';
import { createTaskRuntime } from '../bridge/lib/tasks.mjs';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../bin/dawn');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const hash = data => createHash('sha256').update(data).digest('hex');
const day = '2030-04-08';
const noon = Date.parse(day + 'T12:10:00+08:00');

test('an unresolved pickup prevents a later automatic delivery of the same edition', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-repeat-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'provider'), episode = '202', version = hash(episode).slice(0, 20);
  const schedule = path.join(project, 'out/shortreads/.schedule');
  fs.mkdirSync(schedule, { recursive: true });
  fs.mkdirSync(path.join(project, 'design'));
  write(path.join(project, 'design/selection_rules.json'), { scheduled: { timezone: 'Asia/Shanghai',
    max_per_slot: 1, iso_weekdays: [1], send_at: '12:00', send_until: '13:00' } });
  write(path.join(schedule, day + '.json'), { status: 'ready', slot: day, episode, version, pdf_sha256: hash('sample') });
  for (const status of ['queued', 'unknown']) {
    const home = path.join(root, status);
    fs.mkdirSync(path.join(home, 'state'), { recursive: true });
    write(path.join(home, 'state/account.json'), { botId: 'fixture-bot', userId: owner });
    const paths = { statePath: path.join(home, 'tasks.json'), controlPath: path.join(home, 'control.json'), artifactRoot: home };
    const copy = { id: 'copy', podcast: { op: 'pickup', episode, version },
      status: status === 'queued' ? 'queued' : 'completed',
      events: status === 'queued' ? {} : { done: { kind: 'completed', delivery: { status } } } };
    write(paths.statePath, { version: 1, tasks: { copy }, receipts: {} });
    const result = desktopPodcastSlot(['submit', day, episode, version], { home, paths, project, now: noon });
    assert.equal(result.status, 'suppressed');
    assert.ok(!fs.existsSync(paths.controlPath));
  }
});

test('an archived guide must match the recorded edition before a PDF can be copied', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-guide-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = { statePath: path.join(root, 'tasks.json'), controlPath: path.join(root, 'control.json'),
    artifactRoot: path.join(root, 'artifacts') };
  const dir = path.join(paths.artifactRoot, 'original', '成果', 'r1'), attempt = path.join(paths.artifactRoot, 'copy');
  const cfg = { podcastProjectRoot: path.join(root, 'provider') };
  for (const folder of [dir, attempt, cfg.podcastProjectRoot]) fs.mkdirSync(folder, { recursive: true });
  const edition = { episode: '202', version: 'v2', show: '纸上工坊', title: '线装', guide: '打孔前先对齐。' };
  const pdf = '%PDF-1.4\n% fixture\n';
  const resultArtifacts = [['国际播客短读.pdf', pdf], ['播客记录.json', JSON.stringify(edition)]].map(([name, data]) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    return { name, path: file, sha256: hash(data) };
  });
  const original = { id: 'original', status: 'completed', inputRevision: 1, completedRevision: 1, resultArtifacts,
    podcast: { op: 'produce', slot: { episode: '202', version: 'v2', pdfSha256: hash(pdf) } },
    podcastEdition: { ...edition, guide: '未经审核的改写' } };
  write(paths.statePath, { version: 1, tasks: { original }, receipts: {} });
  const task = { podcast: { op: 'pickup', parentId: 'original', episode: '202', version: 'v2' } };
  const result = runPodcastStep({ task, paths, attempt: { id: 'try', directory: attempt, inputRevision: 1 } }, cfg);
  await assert.rejects(result.done, /导读|版本/);
  assert.deepEqual(fs.readdirSync(attempt), []);
});

function fixtureEdition(project, episode, title) {
  const version = hash(episode).slice(0, 20);
  const folder = path.join(project, 'out/shortreads', episode, version);
  fs.mkdirSync(folder, { recursive: true });
  const edition = { episode, version, title, show: '纸上工坊', guide: '一起试做' + title, audio_sha256: hash('fixture audio ' + episode) };
  write(path.join(folder, 'edition.json'), edition);
  fs.writeFileSync(path.join(folder, 'full.md'), '# ' + title + '\n\n装订师讲解书页的折法。');
  let pdf = '%PDF-1.4\n% fixture ' + episode + '\n';
  const offsets = [0];
  for (const body of ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 300]>>']) {
    offsets.push(pdf.length);
    pdf += offsets.length - 1 + ' 0 obj\n' + body + '\nendobj\n';
  }
  const xref = pdf.length;
  pdf += 'xref\n0 4\n0000000000 65535 f \n' + offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  pdf += 'trailer\n<</Size 4/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
  fs.writeFileSync(path.join(folder, 'short.pdf'), pdf);
  return { ...edition, pdf_sha256: hash(pdf) };
}

test('the paired reader can request, quote, save and receive an approved scheduled edition', { timeout: 65000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-podcast-')));
  const home = path.join(root, 'data'), project = path.join(root, 'provider');
  const clock = path.join(root, 'clock.mjs');
  // Advance normally from a known Monday afternoon in UTC+8, regardless of the CI runner's clock.
  fs.writeFileSync(clock, `const D = Date, shift = ${noon - Date.now()}; globalThis.Date = class extends D {
    static now() { return D.now() + shift; } constructor(...args) { super(...(args.length ? args : [D.now() + shift])); } };`);
  const env = { HOME: root, DAWN_HOME: home, PATH: process.env.PATH, NODE_OPTIONS: '--import=' + pathToFileURL(clock).href };
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 10000 });
  const hooks = {};
  const wechat = await loopbackWeChat(hooks);
  let bridge;
  async function stop() {
    if (!bridge || bridge.exitCode !== null || bridge.signalCode !== null) return;
    const ended = once(bridge, 'exit');
    bridge.kill('SIGTERM');
    await ended;
  }
  t.after(async () => { await stop(); await wechat.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await run('init');
  const scheduled = fixtureEdition(project, '202', '线装的书背');
  const requested = fixtureEdition(project, '101', '折页的方向');
  const slot = (...args) => run('podcast-slot', ...args).then(r => JSON.parse(r.stdout));
  const tuple = [day, scheduled.episode, scheduled.version];
  await assert.rejects(slot('submit', ...tuple), /podcastProjectRoot/);
  const configFile = path.join(home, 'config.json');
  const cfg = read(configFile);
  assert.throws(() => podcastProject({ ...cfg, podcastProjectRoot: cfg.workspace }), /独立/);
  Object.assign(cfg, { podcastProjectRoot: project, codexBin: path.join(import.meta.dirname, 'fixtures/codex.mjs'),
    test: { fixedBase: wechat.base, cdnBase: wechat.base }, taskIntervalMs: 70,
    conversationCuration: false, memoryMaintenance: false, quietStartHour: 0, quietEndHour: 0, proactivePerDay: 40 });
  write(configFile, cfg);
  for (const dir of ['bin', '.venv/bin', 'design', 'out/shortreads/.schedule']) fs.mkdirSync(path.join(project, dir), { recursive: true });
  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(python, path.join(project, '.venv/bin/python'));
  fs.copyFileSync(path.join(import.meta.dirname, 'fixtures/shortread.py'), path.join(project, 'bin/shortread.py'));
  write(path.join(project, 'design/selection_rules.json'), { scheduled: { timezone: 'Asia/Shanghai',
    max_per_slot: 1, iso_weekdays: [1], send_at: '12:00', send_until: '13:00' } });
  write(path.join(project, 'out/shortreads/.schedule', day + '.json'), { status: 'ready', slot: day,
    episode: scheduled.episode, version: scheduled.version, pdf_sha256: scheduled.pdf_sha256 });
  const start = () => { bridge = spawn(process.execPath, [cli, 'start'], { env, stdio: 'ignore' }); };
  const send = (id, text, ref) => {
    const msg = incoming(id, owner, text);
    msg.create_time_ms = noon;
    if (ref) msg.item_list[0].ref_msg = { svr_id: ref };
    wechat.pending.push(msg);
  };
  const tasksFile = path.join(cfg.workspace, 'state/tasks.json');
  const taskFor = op => Object.values(read(tasksFile).tasks).find(task => task.podcast?.op === op && !task.podcast.slot);
  const completed = task => Object.values(task?.events || {}).find(event => event.kind === 'completed');
  const accepted = op => until(() => completed(taskFor(op))?.delivery.status === 'wechat_accepted');
  await assert.rejects(slot('submit', ...tuple), e => e.code === 4 && JSON.parse(e.stdout).reason === 'owner_unavailable');
  await run('login', '--no-open');
  await assert.rejects(slot('submit', day, requested.episode, requested.version), e => JSON.parse(e.stdout).reason === 'not_ready');
  await assert.rejects(slot('submit', '2030-04-09', ...tuple.slice(1)), e => JSON.parse(e.stdout).reason === 'outside_window');
  start();
  send('order', '播客短读 ' + requested.title);
  await accepted('produce');
  const first = completed(taskFor('produce'));
  assert.equal(first.delivery.acceptedParts, 2);
  assert.deepEqual(wechat.uploadHashes, [requested.pdf_sha256]);
  assert.ok(wechat.received.some(msg => msg.item_list[0].text_item?.text.includes(requested.guide)));
  send('quote', '把纸纹那段展开', first.delivery.parts[0].messageId);
  await accepted('lookup');
  assert.equal(taskFor('lookup').podcast.version, requested.version);
  assert.match(completed(taskFor('lookup')).text, /00:00:12–00:00:18[\s\S]+Fold with the grain/);
  send('full', '播客全文');
  await accepted('full');
  assert.match(fs.readFileSync(taskFor('full').resultArtifacts.find(f => f.name.endsWith('.md')).path, 'utf8'), /装订师/);
  send('save', '收藏这期播客');
  await accepted('save');
  const drafts = path.join(cfg.obsidianVault, '30_Resources/Dawn/草稿');
  assert.equal(fs.readdirSync(drafts).length, 1);
  send('list', '播客目录');
  await accepted('list');
  assert.match(completed(taskFor('list')).text, /折页的方向/);
  await stop();
  assert.equal((await slot('submit', ...tuple)).status, 'submitted');
  await assert.rejects(slot('submit', day, requested.episode, requested.version), e => JSON.parse(e.stdout).reason === 'slot_conflict');
  start();
  await until(() => completed(read(tasksFile).tasks['podcast-slot-' + day])?.delivery.status === 'wechat_accepted');
  const status = await slot('status', ...tuple);
  assert.deepEqual(status.parts.map(p => [p.kind, p.status]), [['guide', 'wechat_accepted'], ['pdf', 'wechat_accepted']]);
  assert.ok(status.wechatAcceptedAt && status.enqueuedAt);
  assert.deepEqual(await slot('submit', ...tuple), status);
  assert.equal(wechat.uploadHashes.filter(value => value === scheduled.pdf_sha256).length, 1);
  const replies = () => wechat.received.map(msg => msg.item_list[0].text_item?.text || '');
  send('overview', '播客进度');
  await until(() => replies().some(text => /202.*2\/2.*线装的书背/.test(text)));
  // A request after the slot closes must work without calling the provider again.
  await stop();
  fs.renameSync(path.join(project, 'bin/shortread.py'), path.join(project, 'bin/offline.py'));
  fs.writeFileSync(clock, fs.readFileSync(clock, 'utf8').replace('shift = ', 'shift = 3600000 + '));
  // A desktop submission can hold the control lock while the upload or the send returns.
  const lock = path.join(cfg.workspace, 'state/task-control.json.lock');
  const hold = () => until(() => {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; return false; }
  });
  const release = () => fs.rmSync(lock);
  let uploadBlocked = false, receivedWhileLocked = false;
  hooks.uploaded = async () => {
    if (uploadBlocked) return;
    await hold();
    uploadBlocked = true;
    setTimeout(release, 400);
  };
  hooks.received = async msg => {
    if (!msg.item_list[0].file_item) return;
    await hold();
    receivedWhileLocked = true;
  };
  start();
  send('pick', '取播客 202');
  send('pick', '取播客 202');
  await accepted('pickup');
  assert.ok(uploadBlocked && receivedWhileLocked);
  release();
  delete hooks.received;
  assert.equal(taskFor('pickup').podcast.parentId, 'podcast-slot-' + day);
  assert.equal(completed(taskFor('pickup')).delivery.acceptedParts, 2);
  assert.equal(wechat.uploadHashes.filter(value => value === scheduled.pdf_sha256).length, 2);
  assert.equal(replies().filter(text => text.includes(scheduled.guide)).length, 2);
  assert.deepEqual(await slot('status', ...tuple), status);
  send('again', '播客进度');
  await until(() => replies().some(text => /202.*另行领取 2\/2/.test(text)));
  const original = read(tasksFile).tasks['podcast-slot-' + day];
  const previousUploads = [...wechat.uploadHashes];
  assert.deepEqual(previousUploads, [requested.pdf_sha256, hash('# ' + requested.title + '\n\n装订师讲解书页的折法。'),
    scheduled.pdf_sha256, scheduled.pdf_sha256]);
  const approval = path.join(project, 'out/shortreads/.schedule', day + '.json');
  const ready = read(approval);
  write(approval, { ...ready, status: 'withdrawn' });
  send('revoked', '取播客 202');
  await until(() => replies().some(text => text.includes('审核记录有变化')));
  write(approval, ready);
  fs.appendFileSync(original.resultArtifacts.find(a => a.name.endsWith('.pdf')).path, 'changed');
  send('changed', '取播客 202');
  await until(() => Object.values(read(tasksFile).tasks).some(t => t.podcast?.op === 'pickup' && t.status === 'blocked'));
  assert.deepEqual(wechat.uploadHashes, previousUploads);
  assert.ok(wechat.received.every(msg => msg.to_user_id === owner));
});

for (const reason of ['owner_changed', 'schedule_changed', 'slot_expired']) {
  test('a scheduled task stops before sending when ' + reason, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-slot-'));
    const id = 'podcast-slot-' + day;
    const grant = { slot: day, episode: '202', version: hash('edition').slice(0, 20),
      pdfSha256: hash('pdf'), recipient: hash('first pairing'), opensAt: noon - 60000, expiresAt: noon + 60000 };
    const controlPath = path.join(root, 'control.json');
    let authorized = false, clock = noon, current = true;
    const runtime = createTaskRuntime({ statePath: path.join(root, 'tasks.json'), artifactRoot: path.join(root, 'artifacts'),
      controlPath, now: () => clock, podcastEnabled: true, podcastGrant: () => authorized && grant,
      podcastRecipient: () => reason === 'owner_changed' ? hash('second pairing') : grant.recipient,
      podcastApproval: () => current, canStart: () => false });
    t.after(async () => { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); });
    write(controlPath, { version: 1, requests: [{ action: 'podcast-slot', taskId: id, requestId: id }] });
    runtime.sync();
    assert.equal(runtime.snapshot().tasks[id], undefined);
    authorized = true;
    runtime.sync();
    if (reason === 'schedule_changed') current = false;
    if (reason === 'slot_expired') clock = grant.expiresAt;
    runtime.sync();
    const task = runtime.snapshot().tasks[id];
    assert.equal(task.slotStop, reason);
    assert.equal(task.status, 'cancelled');
    assert.deepEqual(Object.values(task.events), []);
  });
}
