import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildChatPrompt } from '../bridge/lib/chat-prompt.mjs';
import { podcastIntent, podcastCommand, podcastDefinition, podcastRecent } from '../bridge/lib/podcast-request.mjs';
import { acceptedEpisodeTask } from '../bridge/lib/podcast-slot.mjs';
import { createTaskRuntime } from '../bridge/lib/tasks.mjs';
import { submitTaskCommand } from '../bridge/lib/task-protocol.mjs';
import { taskReviewContext } from '../bridge/lib/task-review.mjs';
import { automationLine, deliveryLines, podcastProgress } from '../bridge/lib/personal-progress.mjs';

const now = Date.parse('2030-04-08T04:00:00Z');
const dropped = { status: 'withdrawn', reason: 'proactive_window' };
const accepted = { status: 'wechat_accepted', partCount: 2, acceptedParts: 2,
  parts: ['guide', 'pdf'].map(messageId => ({ status: 'wechat_accepted', messageId })) };
const state = (...tasks) => ({ version: 1, tasks: Object.fromEntries(tasks.map(t => [t.id, t])), receipts: {} });
function issue(n, delivery = dropped, days = 0) {
  const at = new Date(now - days * 86400e3).toISOString(), episode = String(n), version = 'v' + n;
  return { id: 'scheduled-' + n, title: '定期播客短读', status: 'completed', inputRevision: 1, completedRevision: 1,
    createdAt: at, completedAt: at, updatedAt: at, notify: true, steps: [], attempts: [], checkpoints: [], stepIndex: 1, resultArtifacts: [],
    podcast: { op: 'produce', selector: episode, slot: { slot: at.slice(0, 10), episode, version } },
    podcastEdition: { episode, version, title: '纸样' + n },
    events: { done: { id: 'done-' + n, kind: 'completed', inputRevision: 1, createdAt: at, delivery } } };
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-progress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('report status uses the current artifact group and the runtime reminder lifecycle', () => {
  const group = { matchesCurrentArtifacts: true, imagesAccepted: true, complete: true };
  const digest = { date: '2030-04-08', generatedAt: now, outboxedAt: now };
  const line = (lastGroup, extra) => deliveryLines({ digest: { ...digest, delivery: { lastGroup, ...extra } } });
  assert.match(line(group), /微信已受理.*2\/2/);
  for (const changed of [{ matchesCurrentArtifacts: false }, { degraded: true }, { imagesAccepted: false }]) {
    assert.doesNotMatch(line({ ...group, ...changed }), /已受理.*2\/2|已读/);
  }
  assert.match(line(group, { mayPrecedeCurrentGeneration: true }), /本版未确认/);
  assert.match(line({ acceptedParts: ['image:1'] }), /1\/2.*本版未确认/);
  assert.match(line(null), /已入箱/);
  assert.match(deliveryLines({ review: { ...digest, outboxedAt: null } }), /已生成/);
  const snapshot = { running: true, config: { tasks: [
    { id: 'a', title: '纸张库存', trigger: { type: 'poll' } },
    { id: 'b', title: '取样', trigger: { type: 'once' } },
  ] }, tasks: { a: { lifecycle: 'expired' }, b: { lifecycle: 'active', nextDueAt: new Date(now).toISOString() } } };
  assert.match(automationLine(snapshot), /04-08 12:00.*取样/);
  assert.doesNotMatch(automationLine(snapshot), /库存/);
  assert.doesNotMatch(automationLine({ ...snapshot, configError: 'private' }), /取样|private/);
});

test('only an exact standalone request can select a unique, settled edition', t => {
  const dir = temp(t);
  const req = podcastCommand('pickup', '202', undefined, 'source');
  const text = '领取播客第202期。';
  assert.deepEqual(podcastIntent(text), { op: 'pickup', selector: '202' });
  assert.equal(podcastIntent(text, 'quoted'), null);
  for (const input of ['先别取播客 202', '取播客 202 吗？', '取播客 202 和 203', '取播客 ../x', '播客进度']) {
    assert.equal(podcastIntent(input), null);
  }
  for (const input of ['取播客 203', '不要取播客 202', '看看播客 202']) {
    assert.throws(() => submitTaskCommand(req, { statePath: path.join(dir, 'tasks'), controlPath: path.join(dir, 'control'),
      artifactRoot: dir, userMessages: [{ id: 'source', text: input }] }), { code: 'PODCAST_REQUEST' });
  }
  const a = issue(202), b = issue(203);
  b.podcastEdition.title = '202';
  assert.throws(() => podcastDefinition(req, state(b)), /期号/);
  b.podcastEdition.episode = '202';
  assert.throws(() => podcastDefinition(req, state(a, b)), /多个/);
  for (const d of [{ status: 'unknown' }, { status: 'queued' }, { ...accepted, requestPending: true },
    { ...dropped, reason: 'owner_changed' }, { ...dropped, reason: 'schedule_changed' },
    { ...accepted, parts: undefined }, { ...accepted, parts: [accepted.parts[0], accepted.parts[0]] },
    { ...accepted, acceptedParts: 1 }, { ...accepted, parts: [accepted.parts[0], { status: 'wechat_accepted' }] },
    { ...accepted, parts: [accepted.parts[0], { status: 'unknown' }] }]) {
    assert.throws(() => podcastDefinition(req, state(issue(202, d))), /核对/);
  }
  assert.equal(podcastDefinition(req, state(a)).podcast.parentId, a.id);
});

test('a pickup checks the original account and any withdrawal of provider approval', t => {
  const dir = temp(t), scheduled = issue(202);
  scheduled.podcast.slot.recipient = 'original';
  scheduled.slotStop = 'slot_expired';
  const statePath = path.join(dir, 'tasks.json'), controlPath = path.join(dir, 'control.json');
  fs.writeFileSync(statePath, JSON.stringify(state(scheduled)));
  let owner = 'second', approved = true;
  const runtime = createTaskRuntime({ statePath, controlPath, artifactRoot: dir, podcastEnabled: true,
    podcastRecipient: () => owner, podcastApproval: () => approved, canStart: () => false });
  t.after(() => runtime.stop());
  const request = id => {
    const command = podcastCommand('pickup', '202', undefined, id);
    fs.writeFileSync(controlPath, JSON.stringify({ version: 1, requests: [command] }));
    runtime.sync();
    return runtime.snapshot().receipts[command.requestId];
  };
  assert.equal(request('unpaired').status, 'rejected');
  owner = 'original';
  const receipt = request('paired');
  assert.equal(receipt.status, 'accepted');
  approved = false;
  runtime.sync();
  assert.equal(runtime.snapshot().tasks[receipt.taskId].status, 'cancelled');
  assert.equal(request('revoked').status, 'rejected');
});

test('scheduled receipts, subsequent copies and review windows stay distinct', t => {
  const partial = { status: 'partially_accepted', parts: [accepted.parts[0], { status: 'withdrawn' }], partCount: 2, acceptedParts: 1 };
  const copy = { ...issue(300, accepted), podcast: { op: 'pickup', parentId: 'scheduled-204', version: 'v204', episode: '204' } };
  const stale = { ...issue(205), inputRevision: 2 };
  const snapshot = state(issue(200, dropped, 9), issue(201, partial, 3), issue(202, { status: 'unknown' }, 2),
    issue(203, dropped, 1), issue(204), copy, stale);
  const statePath = path.join(temp(t), 'tasks.json');
  fs.writeFileSync(statePath, JSON.stringify(snapshot));
  const gaps = taskReviewContext({ statePath, now, days: 7 }).data.podcastGaps;
  assert.match(gaps, /201.*1\/2/);
  assert.match(gaps, /202.*回执未确认/);
  assert.match(gaps, /203.*0\/2.*窗口/);
  assert.doesNotMatch(gaps, /200|204|205/);
  assert.match(podcastProgress(snapshot), /204.*0\/2.*另行领取 2\/2/);
  assert.equal(podcastRecent(snapshot).find(row => row.episode === '204').delivery, 'withdrawn');
  assert.equal(acceptedEpisodeTask(snapshot, '204', 'v204')?.id, copy.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath)), snapshot);
});

test('completed schedules leave room for other work, while a question gets the matching receipt', () => {
  const project = { ...issue(199, { status: 'local' }, 20), title: '打样清单', podcast: undefined };
  const snapshot = state(project, ...Array.from({ length: 12 }, (_, n) => issue(210 + n, dropped, n)));
  const ask = text => buildChatPrompt({ snapshot, memory: { records: [], text: '' }, prompts: [{ text, at: now }], now }).text;
  assert.match(ask('早上好'), /打样清单/);
  assert.doesNotMatch(ask('早上好'), /纸样|定期播客/);
  assert.match(ask('第221期播客发了吗？'), /221.*0\/2.*窗口/);
  assert.doesNotMatch(ask('第221期播客发了吗？'), /纸样210|已读/);
  assert.doesNotMatch(podcastProgress(snapshot), /纸样221/);
});
