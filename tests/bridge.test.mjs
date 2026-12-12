import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { owner, incoming, until, loopbackWeChat } from './fixtures/wechat.mjs';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../bin/dawn');
const fixture = path.join(import.meta.dirname, 'fixtures/codex.mjs');
test('clean install, QR binding, owner-only chat, restart deduplication and local memory', { timeout: 50000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-e2e-')));
  const home = path.join(root, 'data');
  const traceFile = path.join(root, 'codex-trace.jsonl');
  const env = { HOME: root, PATH: process.env.PATH, DAWN_HOME: home, DAWN_TEST_CODEX_TRACE: traceFile, DAWN_TEST_HOLD_CATALOG: '1' };
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 15000 });
  await run('init');
  const configFile = path.join(home, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(cfg.chatServiceTier, 'standard');
  assert.equal(cfg.singleTextMergeSeconds, 0.35);
  assert.deepEqual(JSON.parse((await run('status')).stdout).paired, false);
  const { base, received, pending, close } = await loopbackWeChat();
  let bridge;
  async function stop() {
    if (!bridge || bridge.exitCode !== null || bridge.signalCode !== null) return;
    const ended = once(bridge, 'exit');
    bridge.kill('SIGTERM');
    await ended;
  }
  t.after(async () => { await stop(); await close(); fs.rmSync(root, { recursive: true, force: true }); });
  Object.assign(cfg, { test: { fixedBase: base, cdnBase: base }, codexBin: fixture,
    mergeSeconds: 1.5, singleTextMergeSeconds: 0.04, chatServiceTier: 'fast',
    conversationCuration: false, memoryMaintenance: false, reminders: false });
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  await run('init');
  assert.equal(JSON.parse(fs.readFileSync(configFile)).codexBin, fixture);
  await run('login', '--no-open');
  assert.equal(JSON.parse((await run('status')).stdout).paired, true);
  assert.equal(fs.statSync(path.join(home, 'state/account.json')).mode & 0o077, 0);
  const start = () => { bridge = spawn(process.execPath, [cli, 'start'], { env, stdio: 'ignore' }); };
  const state = () => JSON.parse(fs.readFileSync(path.join(home, 'state/bridge-state.json')));
  const entry = id => state().inbox['fixture-bot:' + owner + ':' + id];
  const idleAfter = id => entry(id)?.status === 'done' && Object.keys(state().jobs).length === 0;
  const first = incoming('101', owner, '保存纸样。');
  start();
  await until(() => fs.existsSync(traceFile) && fs.readFileSync(traceFile, 'utf8').includes('"models"'));
  pending.push(incoming('100', 'outsider', '外部消息'), first, first);
  const replies = () => received.map(msg => msg.item_list[0].text_item?.text);
  await until(() => replies().includes('纸样收到了。'));
  await until(() => idleAfter('101'));
  const plain = entry('101');
  assert.ok(plain.mergeReleasedAt - plain.mergeQueuedAt < 1400);
  const burst = [incoming('103', owner, '牛皮纸做封面。'), incoming('104', owner, '书脊要能摊平。')];
  pending.push(...burst);
  await until(() => idleAfter('104'));
  assert.equal(entry('103').jobId, entry('104').jobId);
  assert.ok(entry('104').mergeReleasedAt - entry('104').mergeQueuedAt >= 1450);
  const quoted = incoming('105', owner, '给这页加个折角。');
  quoted.item_list[0].ref_msg = { title: '样本的第三页' };
  pending.push(quoted);
  await until(() => idleAfter('105'));
  assert.ok(entry('105').mergeReleasedAt - entry('105').mergeQueuedAt >= 1450);
  const fastStatus = JSON.parse((await run('status')).stdout);
  assert.equal(fastStatus.chatServiceTier, 'fast');
  assert.equal(fastStatus.backgroundServiceTier, 'standard');
  await stop();
  // An existing v0.1 installation keeps its configured merge window on upgrade.
  delete cfg.chatServiceTier;
  delete cfg.singleTextMergeSeconds;
  cfg.mergeSeconds = 0.02;
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  fs.writeFileSync(path.join(cfg.workspace, 'memory/now.md'),
    '- [等待:proof] 等谁：印刷厂；等什么：纸张报价；复查：2030-04-10（Dawn安排）\n');
  const tasksFile = path.join(cfg.workspace, 'state/tasks.json');
  const tasks = JSON.parse(fs.readFileSync(tasksFile));
  for (const [id, title, reason] of [['ink', '油墨', '等工坊回信'], ['paper', '封面', '等你确认纸张厚度']]) {
    tasks.tasks[id] = { id, title, status: 'waiting', waitingFor: { type: 'event', reason },
      inputRevision: 1, updatedAt: new Date().toISOString(), events: {}, attempts: [], checkpoints: [], stepIndex: 0, steps: [] };
  }
  fs.writeFileSync(tasksFile, JSON.stringify(tasks));
  pending.push(first, incoming('102', owner, '播客目录'));
  start();
  await until(() => received.length >= 4 && idleAfter('102'));
  const legacyStatus = JSON.parse((await run('status')).stdout);
  assert.equal(legacyStatus.singleTextMergeSeconds, cfg.mergeSeconds);
  assert.equal(legacyStatus.chatServiceTier, 'standard');
  pending.push(incoming('106', owner, '今天有什么要我处理的？'), incoming('107', owner, '播客进度'));
  await until(() => received.length === 6);
  const progress = replies().find(text => text.includes('我的进展'));
  assert.match(progress, /等你回复.*封面[\s\S]*等新进展.*油墨/);
  assert.match(progress, /印刷厂.*纸张报价.*2030-04-10.*复查日/);
  assert.doesNotMatch(progress, /后端|额度|已读/);
  assert.ok(replies().some(text => /未启用播客/.test(text)));
  await stop();
  assert.equal(received.length, 6);
  assert.ok(received.every(msg => msg.to_user_id === owner));
  const calls = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.filter(call => call.args).map(call => call.args), [['debug', 'models']]);
  assert.ok(calls.some(call => call.event === 'catalog-stopped'));
  const tiers = ['priority', 'priority', 'priority', 'default'];
  assert.deepEqual(calls.filter(call => call.method === 'turn/start').map(call => call.tier), tiers);
  assert.deepEqual(calls.filter(call => call.method?.startsWith('thread/')).map(call => call.tier), tiers);
  const { stdout } = await exec(process.execPath, [path.join(cfg.workspace, 'tools/memory.mjs'), 'recall', '纸样'], {
    env: { ...env, DAWN_MEMORY_DIR: path.join(cfg.workspace, 'memory'),
      DAWN_MEMORY_JOURNAL: path.join(cfg.workspace, 'state/memory-transaction.json'),
      DAWN_CONVERSATIONS_INDEX: path.join(cfg.workspace, 'state/conversations.sqlite') }
  });
  assert.match(stdout, /保存纸样/);
  assert.doesNotMatch(stdout, /外部消息/);
});
