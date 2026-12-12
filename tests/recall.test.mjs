import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureConversation, conversationContext } from '../bridge/lib/conversation-memory.mjs';

function archive(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dawn-recall-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { memoryDir: path.join(root, 'memory'), indexPath: path.join(root, 'index.sqlite'),
    outputDir: path.join(root, 'exports'), records: [] };
  let sequence = 0;
  const add = (text, extra = {}) => captureConversation({ sourceId: String(++sequence), role: 'user',
    at: new Date(Date.UTC(2030, 0, 1, 0, sequence)).toISOString(), text, factVersions: {}, ...extra }, options);
  const output = (names, extra) => add(names.map(n => '[[发送文件: ' + path.join(options.outputDir, n) + ']]').join('\n'),
    { role: 'assistant', ...extra });
  const ask = (query, extra) => conversationContext({ query, newSession: false, ...extra }, options);
  return { add, output, ask, options };
}

test('a paraphrase needs the same two clues in a single attributable message', t => {
  const { add, ask } = archive(t);
  const found = add('想做一本京都的旅游手册，先试骑马钉。');
  add('京都的纸铺周一休息。');
  add('旅游手册用浅灰色封面。');
  const query = '之前想去京都旅行';
  assert.deepEqual(ask(query).ids, [found.id]);
  assert.match(ask(query).text, /用户原话.*骑马钉/);
  for (const q of ['之前想去大阪旅行', '之前不想去京都旅行', '之前2031年想去京都旅行', '怎么保养裁纸刀']) {
    assert.deepEqual(ask(q).ids, []);
  }
  assert.deepEqual(ask(query, { seenIds: [found.id] }).ids, []);
  assert.deepEqual(ask(query, { exclude: [found.source.key] }).ids, []);
  add('京都旅游手册还可以用线装。');
  assert.deepEqual(ask(query).ids, []);
});

test('an assistant-only name points to a discussion without turning it into a user decision', t => {
  const { add, ask } = archive(t);
  const user = add('书签上需要一个图案。');
  const reply = add('建议叫纸鸢藏书印，先刻一个样品。', { role: 'assistant', replyTo: [user.id] });
  const result = ask('还记得那次说的纸鸢藏书印吗？');
  assert.deepEqual(result.ids, [reply.id]);
  assert.match(result.text, /历史定位.*助手/);
  assert.doesNotMatch(result.text, /刻一个样品|用户原话/);
});

test('after an unrelated correction, explicit lookup returns only an ID and date', t => {
  const { add, ask, options } = archive(t);
  const old = add('帮我查活字印刷展，周四出发。', { factVersions: { cover: 1 } });
  add('封面用青绿色，顺便去看纸张展。', { factVersions: { cover: 1 } });
  const previous = { id: 'cover', value: '青绿色', subject: '封面色', revision: 1, status: 'active',
    source: { kind: 'user', reference: 'before' } };
  const current = { ...previous, value: '赭石色', revision: 2, source: { kind: 'user', reference: 'fix', at: '2030-01-02T00:00:00Z' } };
  const folder = path.join(options.memoryDir, 'log');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '2030-01-02.md'), '<!-- dawn-memory-history ' +
    JSON.stringify({ id: 'cover', revision: 2, previous, current }) + ' -->');
  options.records = [current];
  const result = ask('上次活字印刷展');
  assert.deepEqual(result.ids, [old.id]);
  assert.match(result.text, /2030-01-01.*历史定位/);
  assert.doesNotMatch(result.text, /周四|帮我查|封面色/);
  assert.deepEqual(ask('活字印刷展').ids, []);
  assert.deepEqual(ask('上次纸张展').ids, []);
  options.records = [{ ...current, status: 'withdrawn' }];
  assert.deepEqual(ask('上次活字印刷展').ids, []);
});

test('revisions locate assistant exports by subject, type and position within one answer', t => {
  const { output, ask, options } = archive(t);
  const issue = output(['木刻-封面.png', '木刻-扉页.png', '木刻-封底.png']);
  output(['木刻.pdf']);
  output(['剪纸-封面.png']);
  output(['木刻-封面.png'], { role: 'user' });
  const result = ask('上次那组图里的第2张改成2031年');
  assert.deepEqual(result.ids, [issue.id]);
  assert.match(result.text, /旧稿定位.*木刻-扉页\.png/);
  assert.doesNotMatch(result.text, /封面|封底|发送文件|exports/);
  assert.match(ask('木刻那张封面图只改标题').text, /旧稿定位.*木刻-封面/);
  assert.match(ask('上次那份木刻 PDF 只改字号').text, /木刻\.pdf/);
  for (const q of ['上次那组图里的第4张改成横版', '更新之前的水彩图', '刚才我发给你的那张图再改一次']) {
    assert.deepEqual(ask(q).ids, []);
  }
  assert.deepEqual(ask('上次那组图改成竖版', { hasAttachments: true }).ids, []);
  output(['../outside.png']);
  assert.deepEqual(ask('改一下上次那张 outside 图').ids, []);
  output(['木刻-封面.png'], { factVersions: { obsolete: 1 } });
  assert.deepEqual(ask('木刻那张封面图只改标题').ids, []);
  assert.ok(!fs.existsSync(options.outputDir), 'lookup does not open or manufacture exports');
});
