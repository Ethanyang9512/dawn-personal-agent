#!/usr/bin/env node
// Offline stdio peer for the production Codex transport.
import { createInterface } from 'node:readline';
import fs from 'node:fs';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
function trace(record) {
  if (process.env.DAWN_TEST_CODEX_TRACE) fs.appendFileSync(process.env.DAWN_TEST_CODEX_TRACE, JSON.stringify(record) + '\n');
}
if (process.argv[2] === 'debug') {
  if (process.env.DAWN_TEST_HOLD_CATALOG === '1') {
    process.once('SIGTERM', () => { trace({ event: 'catalog-stopped' }); process.exit(0); });
    setInterval(() => {}, 1000);
  }
  trace({ args: process.argv.slice(2) });
} else if (process.argv[2] === 'exec') {
  for await (const chunk of process.stdin) { /* consume the fixture prompt */ }
  trace({ args: process.argv.slice(2) });
  send({ type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3, note: 'ignored' } });
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === 'initialize') send({ id, result: { userAgent: 'dawn-fixture' } });
    else if (method === 'thread/start' || method === 'thread/resume') {
      trace({ method, tier: params.serviceTier });
      send({ id, result: { thread: { id: 'fixture-thread' }, serviceTier: params.serviceTier } });
    } else if (method === 'turn/start') {
      trace({ method, tier: params.serviceTier });
      const prompt = params.input[0].text;
      const text = prompt.includes('纸样') ? '纸样收到了。' : '这是第二轮。';
      send({ id, result: { turn: { id: 'fixture-turn' } } });
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text } } });
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    } else send({ id, error: { code: -32601, message: 'Unsupported fixture method' } });
  }
}
