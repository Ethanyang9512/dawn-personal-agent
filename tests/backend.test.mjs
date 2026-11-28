import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { backendOptions } from '../bridge/lib/backend.mjs';
import { runDurableChat } from '../bridge/lib/durable-chat.mjs';

test('background app-server and exec use Standard with Fast configured for chat', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-backend-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, 'calls.jsonl');
  const env = { HOME: root, PATH: process.env.PATH, DAWN_TEST_CODEX_TRACE: trace };
  const cfg = { workspace: root, codexHome: root, codexBin: path.join(import.meta.dirname, 'fixtures/codex.mjs'), chatServiceTier: 'fast' };
  const task = backendOptions(cfg, { env });
  const options = { cwd: root, prompt: 'Finish the sample binding plan.', idleMs: 5000, maxMs: 10000 };
  const chat = await task.runner({ ...task, ...options, sessionId: 'fixture-thread' }).done;
  assert.equal(chat.isError, false);
  assert.equal(chat.serviceTier, 'default');
  assert.ok(chat.timings.processClosedMs >= chat.timings.turnCompletedMs);
  const pipeline = backendOptions(cfg, { env, foreground: true, pipeline: true });
  const result = await pipeline.runner({ ...pipeline, ...options }).done;
  assert.equal(result.isError, false);
  assert.deepEqual(result.usage, { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3 });
  const [resume, turn, exec] = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(resume, { method: 'thread/resume', tier: 'default' });
  assert.deepEqual(turn, { method: 'turn/start', tier: 'default' });
  assert.ok(exec.args.includes('service_tier="default"'));
  assert.ok(exec.args.includes('sandbox_mode="read-only"'));
});

test('worker exit returns its saved result before the next recovery poll', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-worker-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'cancel.json'), '{}');
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, _ms, ...args) => interval(fn, 30000, ...args));
  const run = runDurableChat({ directory, prompt: 'sample' });
  try {
    const result = await Promise.race([run.done, delay(5000, null, { ref: false })]);
    assert.equal(result?.cancelled, true);
  } finally { run.detach(); }
});
