import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readTasks, writeTaskJson } from './task-protocol.mjs';
import { readConversation } from './conversation-memory.mjs';
import { listNotebook, readNotebook, saveDraft } from './dawn-notebook.mjs';
import { explicitPodcastSave } from './podcast-request.mjs';
import { podcastProject, readyPodcastSlot } from './podcast-slot.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw Object.assign(new Error(message), { code: 'PODCAST_HOST' }); };
const display = value => value.replaceAll('[[', '［［');
const clip = (s, n) => s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…';
function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail('播客结果缺少有效的' + label);
  return value.trim();
}
function edition(result) {
  return { episode: text(result.episode, '期号', 180), version: text(result.version, '音轨版本', 180) };
}
function readExport(project, name, ext) {
  const expected = path.join(fs.realpathSync(project), 'out', 'shortreads');
  if (typeof name !== 'string' || !path.isAbsolute(name) || !path.resolve(name).startsWith(expected + path.sep) || path.extname(name).toLowerCase() !== ext ||
      fs.realpathSync(expected) !== expected || !fs.realpathSync(name).startsWith(expected + path.sep)) fail('节目产物路径或格式不符合约定');
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 100 * 1024 * 1024) fail('节目产物不可读或超过微信附件上限');
    const bytes = fs.readFileSync(fd);
    if (ext === '.pdf') {
      if (bytes.subarray(0, 5).toString() !== '%PDF-' || !bytes.subarray(-2048).includes(Buffer.from('%%EOF'))) fail('短读 PDF 未通过文件完整性检查');
    } else if (!new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()) fail('播客全文为空');
    return bytes;
  } finally { fs.closeSync(fd); }
}

const clock = value => [Math.floor(value / 3600), Math.floor(value / 60) % 60, Math.floor(value) % 60].map(n => String(n).padStart(2, '0')).join(':');
function passage(s) {
  if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start) fail('回听位置无效');
  const speaker = s.speaker ? text(s.speaker, '说话人', 300) : '说话人未确认';
  return { speaker, title: text(s.title, '段落标题', 1000), start: s.start, end: s.end,
    english: text(s.english, '英文原话', 50000), chinese: text(s.chinese, '中文回答', 50000),
    ...(s.translation ? { translation: text(s.translation, '原句译文', 50000) } : {}) };
}
function accept(result, context, project) {
  const { task, attempt } = context, spec = task.podcast;
  let record, summary;
  if (spec.op === 'list') {
    if (!Array.isArray(result.episodes)) fail('播客目录格式无效');
    const episodes = result.episodes.slice(0, 20).map(e => ({ episode: text(e.episode, '期号', 180),
      title: text(e.title, '节目名', 500), show: text(e.show, '栏目', 300) }));
    record = { episodes };
    summary = episodes.length ? episodes.slice(0, 8).map(e => clip(e.show + ' · ' + e.title, 160)).join('\n') : '目前还没有可以点播的节目。';
  } else {
    record = edition(result);
    if ((spec.slot || spec.op !== 'produce') && (record.episode !== spec.episode || record.version !== spec.version)) fail('回传内容与本次短读的期号或音轨版本不一致');
    if (spec.slot && (!/^[a-f0-9]{64}$/.test(result.audio_sha256 || '') || result.pdf_sha256 !== spec.slot.pdfSha256 ||
      readyPodcastSlot(project, spec.slot.slot, spec.episode, spec.version) !== result.pdf_sha256)) fail('正式版本与已审核排期的指纹不一致');
    if (result.audio_sha256 !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(result.audio_sha256) || (spec.audioSha256 && result.audio_sha256 !== spec.audioSha256)) fail('音频指纹与短读不符');
      record.audioSha256 = result.audio_sha256;
    }
    if (spec.op === 'produce') {
      Object.assign(record, { show: text(result.show, '栏目', 300), title: text(result.title, '节目名', 500), guide: text(result.guide, '导读', 1000) });
      const bytes = readExport(project, result.pdf, '.pdf');
      if (result.pdf_sha256 !== undefined && result.pdf_sha256 !== hash(bytes)) fail('PDF 内容与制作端的验收哈希不一致');
      if (Number.isFinite(Date.parse(result.issued_at))) record.generatedAt = result.issued_at;
      record.generatedObservedAt = new Date().toISOString();
      fs.writeFileSync(path.join(attempt.directory, '国际播客短读.pdf'), bytes, { flag: 'wx', mode: 0o600 });
      summary = clip(record.show + ' · ' + record.title, 260) + '\n\n' + record.guide;
    } else if (spec.op === 'full') {
      const bytes = readExport(project, result.file, '.md');
      fs.writeFileSync(path.join(attempt.directory, '播客全文.md'), bytes, { flag: 'wx', mode: 0o600 });
      summary = '这份全文对应你收到的那版短读。';
    } else {
      if (!Array.isArray(result.sections)) fail('原话查询没有返回有效段落');
      record.sections = result.sections.map(passage);
      const passages = record.sections.map(s => s.title + '\n' + s.chinese + '\n\n节目原句 · ' + s.speaker + ' · ' + clock(s.start) + '–' + clock(s.end) +
        '\n“' + s.english + '”' + (s.translation ? '\n这句译文 · ' + s.translation : ''));
      const full = passages.join('\n\n') || '同版音轨里没有找到能对上这个问题的原句。可以再给我一个人名或关键词。';
      fs.writeFileSync(path.join(attempt.directory, '原话与译文.md'), full + '\n', { flag: 'wx', mode: 0o600 });
      record.attachExcerpt = full.length > 1700;
      summary = record.attachExcerpt ? '这段中英文较长，完整原话、译文、说话人和回听时间都在附件里。' : full;
    }
  }
  return { record, summary: display(summary) };
}
function originalEpisode(context) {
  const spec = context.task.podcast, parent = readTasks(context.paths).tasks[spec.parentId];
  const edition = parent?.podcastEdition, artifact = parent?.resultArtifacts.find(a => a.name === '国际播客短读.pdf');
  if (!edition || edition.episode !== spec.episode || edition.version !== spec.version || !artifact ||
    fs.realpathSync(artifact.path) !== path.join(fs.realpathSync(context.paths.artifactRoot), parent.id, '成果', 'r' + parent.completedRevision, artifact.name)) fail('原版短读的版本或位置已变化，需核对');
  const bytes = fs.readFileSync(artifact.path);
  if (hash(bytes) !== artifact.sha256) fail('原版短读已变化，需核对');
  return { parent, edition, artifact, bytes };
}
function pickupEpisode(context) {
  const { parent, edition, artifact, bytes } = originalEpisode(context), slot = parent.podcast.slot;
  if (parent.status !== 'completed' || parent.inputRevision !== parent.completedRevision || slot?.pdfSha256 !== artifact.sha256 ||
      slot.episode !== edition.episode || slot.version !== edition.version || artifact.audience === 'internal') fail('原版与审核记录不一致，未交付');
  const record = parent.resultArtifacts.find(a => a.name === '播客记录.json');
  if (!record || fs.realpathSync(record.path) !== path.join(path.dirname(fs.realpathSync(artifact.path)), record.name))
    fail('原版导读位置已变化，未交付');
  const archived = fs.readFileSync(record.path);
  if (hash(archived) !== record.sha256 || !isDeepStrictEqual(JSON.parse(archived), edition)) fail('原版导读与存档不一致，未交付');
  fs.writeFileSync(path.join(context.attempt.directory, artifact.name), bytes, { flag: 'wx', mode: 0o600 });
  return { record: edition, summary: display(clip(edition.show + ' · ' + edition.title, 260) + '\n\n' + edition.guide) };
}
function saveEpisode(context, cfg) {
  if (!cfg.obsidianVault) fail('Dawn 尚未配置收藏用的 Obsidian 笔记库');
  const spec = context.task.podcast, { edition, artifact } = originalEpisode(context);
  const options = { memoryDir: path.join(cfg.workspace, 'memory'), journalPath: path.join(cfg.workspace, 'state/memory-transaction.json'),
    indexPath: path.join(cfg.workspace, 'state/conversations.sqlite'), vaultDir: cfg.obsidianVault };
  const sourceId = hash('wechat:' + spec.sourceId), source = readConversation(sourceId, options);
  if (source.role !== 'user' || source.stale || !explicitPodcastSave(source.text)) fail('收藏需要本轮微信中的明确委托');
  const id = 'podcast-' + hash(JSON.stringify([spec.episode, spec.version])).slice(0, 24);
  const existing = listNotebook(options).some(n => n.id === 'draft:' + id);
  const note = existing ? readNotebook('draft:' + id, options) : saveDraft({ id, title: clip(edition.title.replace(/[\r\n]+/g, ' '), 80),
    text: edition.show + '\n\n' + edition.guide + '\n\n[打开已验收的短读 PDF](' + pathToFileURL(artifact.path).href + ')\n\n音轨版本 ' + edition.version,
    sources: [sourceId], expectedSha256: null }, options);
  if (note.stale || !fs.existsSync(note.path)) fail('收藏笔记的现行版本需要核对');
  return { record: { episode: spec.episode, version: spec.version, noteId: note.id },
    summary: display('《' + clip(edition.title, 150) + '》已收藏到 Obsidian，笔记里可以打开这版短读。') };
}

export function runPodcastStep(context, cfg) {
  const { task, attempt } = context, spec = task.podcast;
  const root = podcastProject(cfg);
  if (!root || !path.isAbsolute(root)) fail('这台宿主尚未配置播客项目');
  if (!fs.realpathSync(attempt.directory).startsWith(fs.realpathSync(context.paths.artifactRoot) + path.sep)) fail('播客执行目录超出成果范围');
  function checkpoint({ record, summary }) {
    writeTaskJson(path.join(attempt.directory, '播客记录.json'), record);
    writeTaskJson(path.join(attempt.directory, 'checkpoint.json'), { attemptId: attempt.id, inputRevision: attempt.inputRevision, status: 'done', summary });
    return {};
  }
  const reportError = error => {
    if (error.code === 'PODCAST_HOST') throw error;
    fail('本次办理所需的节目文件或收藏笔记无法核验，请核对原资料。');
  };
  if (spec.op === 'save' || spec.op === 'pickup') return { done: Promise.resolve().then(() => checkpoint(spec.op === 'pickup' ? pickupEpisode(context) : saveEpisode(context, cfg))).catch(reportError), cancel() {} };
  // One fixed interpreter, script and argument grammar. No chat-supplied cwd, environment, files or shell.
  const script = path.join(root, 'bin/shortread.py');
  if (!fs.existsSync(script) || fs.realpathSync(script) !== script) fail('请在宿主制作端的 bin 目录安装 shortread.py');
  const args = [script, spec.slot ? 'published' : spec.op];
  if (spec.slot) args.push('--selector', spec.episode, '--version', spec.version);
  else if (spec.op === 'produce') args.push('--selector', spec.selector, '--request-id', task.id);
  else if (['full', 'lookup'].includes(spec.op)) {
    args.push('--selector', spec.episode, '--version', spec.version);
    if (spec.op === 'lookup') args.push('--query', spec.query);
  } else if (spec.op !== 'list') fail('未知的播客办理操作');
  const env = Object.fromEntries(['HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'DAWN_HOME'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  if (spec.slot) env.PYTHONDONTWRITEBYTECODE = '1';
  env.PATH = [...new Set([path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(path.delimiter);
  const child = spawn(path.join(root, '.venv/bin/python'), args, { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let cancelled = false, overflow = false, timedOut = false, killTimer, length = 0;
  const out = [];
  function signal(name) { if (child.pid) { try { process.kill(-child.pid, name); } catch { /* exited */ } } }
  function stop() { signal('SIGTERM'); killTimer ||= setTimeout(() => signal('SIGKILL'), 2000); killTimer.unref(); }
  const timeout = setTimeout(() => { timedOut = true; stop(); }, (cfg.maxRunMinutes || 180) * 60000);
  child.stdout.on('data', bytes => {
    length += bytes.length;
    if (length <= 4 * 1024 * 1024) out.push(bytes);
    else if (!overflow) { overflow = true; stop(); }
  });
  child.stderr.resume(); // Third-party diagnostics can contain private host paths; only the fixed result contract enters chat.
  const done = new Promise((resolve, reject) => {
    child.once('error', () => reject(Object.assign(new Error('播客程序启动失败，请核对项目运行环境。'), { code: 'PODCAST_HOST' })));
    child.once('close', code => {
      clearTimeout(timeout); clearTimeout(killTimer);
      try {
        if (cancelled) return resolve({ cancelled: true });
        if (overflow) fail('播客结果超出单次读取上限');
        if (timedOut) fail('本次制作超时，可以恢复任务接着同一期办理。');
        if (code !== 0) fail('播客程序未能完成，原任务和已有制作进展已保留。');
        let result; try { result = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { fail('播客程序未返回可验收的结果'); }
        if (!result || typeof result !== 'object') fail('播客程序未返回可验收的结果');
        resolve(checkpoint(accept(result, context, root)));
      } catch (error) { reject(error); }
    });
  });
  return { pid: child.pid, done: done.catch(reportError), cancel() { cancelled = true; stop(); } };
}
