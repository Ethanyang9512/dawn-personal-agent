import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { dataHome } from './locations.mjs';
import { readTaskJson, readTasks, withTaskSubmissionLock, writeTaskJson } from './task-protocol.mjs';

const issue = /^\d{3,8}$/, versionId = /^[a-f0-9]{20}$/, checksum = /^[a-f0-9]{64}$/;
const bad = (reason, message, exitCode = 4) => { throw Object.assign(Error(message), { reason, exitCode }); };
export const slotTaskId = slot => 'podcast-slot-' + slot;
export const beijingDate = now => new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
export function podcastProject(cfg) {
  if (cfg.podcastProjectRoot == null) return null;
  if (typeof cfg.podcastProjectRoot !== 'string' || !path.isAbsolute(cfg.podcastProjectRoot))
    bad('invalid_project', 'podcastProjectRoot 需要宿主制作端的绝对路径');
  let root;
  try { root = fs.realpathSync(cfg.podcastProjectRoot); }
  catch { bad('invalid_project', '播客制作端目录暂不可用，请检查本机配置'); }
  const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
  const dataDirs = [dataHome(), cfg.workspace, cfg.obsidianVault, cfg.taskArtifactRoot].filter(Boolean);
  if (root === path.parse(root).root || dataDirs.some(dir => overlaps(root, fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir))))
    bad('invalid_project', '播客制作端需要独立于 Dawn 的数据、工作区和笔记库');
  return root;
}
export function pairedPodcastRecipient(account) {
  if (!account?.botId || !account.userId) return null;
  return createHash('sha256').update(JSON.stringify([account.botId, account.userId.toLowerCase()])).digest('hex');
}
function projectJson(project, ...parts) {
  const root = fs.realpathSync(project), name = path.join(root, ...parts);
  if (!fs.existsSync(name) || fs.realpathSync(name) !== name || !fs.statSync(name).isFile()) bad('not_ready', '缺少可信的项目排期文件');
  return readTaskJson(name, null);
}
function slotTime(project, slot) {
  const spec = projectJson(project, 'design', 'selection_rules.json')?.scheduled;
  const hhmm = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (spec?.timezone !== 'Asia/Shanghai' || spec.max_per_slot !== 1 || !Array.isArray(spec.iso_weekdays) ||
      !spec.iso_weekdays.length || !spec.iso_weekdays.every(n => Number.isInteger(n) && n >= 1 && n <= 7) ||
      !hhmm.test(spec.send_at) || !hhmm.test(spec.send_until) || spec.send_at >= spec.send_until) bad('invalid_schedule', '播客排期规则无效');
  if (!spec.iso_weekdays.includes(new Date(slot + 'T00:00:00Z').getUTCDay() || 7)) bad('outside_window', '这天没有安排推送', 3);
  return { opensAt: Date.parse(slot + 'T' + spec.send_at + ':00+08:00'), expiresAt: Date.parse(slot + 'T' + spec.send_until + ':00+08:00') };
}
export function readyPodcastSlot(project, slot, episode, version) {
  const row = projectJson(project, 'out', 'shortreads', '.schedule', slot + '.json');
  if (row?.status !== 'ready' || row.slot !== slot || row.episode !== episode || row.version !== version || !checksum.test(row.pdf_sha256 || ''))
    bad('not_ready', '这期、版本和 PDF 指纹尚未通过该日排期的审核');
  return row.pdf_sha256;
}
const slotFile = (home, slot) => path.join(home, 'state', 'podcast-slots', slot + '.json');
const readGrant = (home, slot) => readTaskJson(slotFile(home, slot), null);
const edition = t => t.podcast?.op === 'pickup' ? t.podcast : t.podcastEdition;
export function acceptedEpisodeTask(state, episode, version, pdfSha256, except) {
  return Object.values(state.tasks).find(t => t.id !== except && edition(t)?.version === version &&
    (edition(t).episode === episode || t.resultArtifacts?.some(a => a.name.endsWith('.pdf') && a.sha256 === pdfSha256)) &&
    ['produce','pickup'].includes(t.podcast?.op) && t.status === 'completed' && Object.values(t.events).some(e => {
      if (e.kind !== 'completed' || e.inputRevision !== t.completedRevision) return false;
      const pdf = e.delivery.parts?.at(-1);
      return pdf?.status === 'wechat_accepted' && !!pdf.messageId && !pdf.lastError;
    }));
}
export function slotStatus(grant, input, state, now) {
  const { slot, episode, version } = input, taskId = slotTaskId(slot);
  const base = { slot, episode, version, taskId, status: 'not_submitted', acceptedParts: 0, partCount: 2, parts: [], reason: null };
  if (!grant) return base;
  if (grant.episode !== episode || grant.version !== version) bad('slot_conflict', '该日已绑定另一份短读');
  const t = state.tasks[taskId], event = Object.values(t?.events || {}).find(e => e.kind === 'completed');
  const d = event?.delivery, parts = (d?.parts || []).map((v, i) => ({
    kind: i ? 'pdf' : 'guide', status: v.status, messageId: v.messageId || null, clientId: v.clientId || null, acceptedAt: v.status === 'wechat_accepted' ? v.at || null : null,
  }));
  const reason = d?.status === 'wechat_accepted' ? null : t?.slotStop || grant.skipReason || t?.blocker?.code || d?.reason || null;
  const stopped = { already_delivered: 'already_delivered', previous_partial_or_unknown: 'suppressed', schedule_changed: 'blocked', owner_changed: 'withdrawn' }[reason] || 'expired';
  let status = d?.reason === 'artifact_unavailable' ? 'blocked' : d?.status || (t?.status === 'blocked' ? 'blocked' : t ? 'processing' : 'submitted');
  if (grant.skipReason || t?.slotStop || now >= grant.expiresAt) {
    if (!['wechat_accepted','partially_accepted','unknown','blocked'].includes(status)) {
      if (d?.requestPending) status = 'in_flight';
      else if (parts.some(p => !['wechat_accepted','withdrawn','unknown'].includes(p.status))) status = 'closing';
      else status = parts.some(p => p.status === 'wechat_accepted') ? 'partially_accepted' : stopped;
    }
  }
  return { ...base, status, reason: reason || (status === 'expired' ? 'slot_expired' : null), parts, acceptedParts: d?.acceptedParts || 0,
    ...(t?.blocker ? { error: { code: t.blocker.code, message: t.blocker.message } } : {}),
    submittedAt: grant.submittedAt, verifiedAt: t?.resultArtifacts?.find(a => a.name.endsWith('.pdf'))?.verifiedAt || null,
    enqueuedAt: d?.enqueuedAt || null, wechatAcceptedAt: status === 'wechat_accepted' ? parts.map(p => p.acceptedAt).filter(Boolean).sort().at(-1) || d.updatedAt : null };
}
function validateInput(slot, episode, version) {
  const time = Date.parse(slot + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(slot) || !Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== slot || !issue.test(episode) || !versionId.test(version))
    bad('invalid_arguments', '需要 YYYY-MM-DD、3–8 位期号和 20 位小写十六进制版本', 2);
}
export function desktopPodcastSlot(args, { home, project, paths, now = Date.now() }) {
  const [command, slot, episode, version] = args;
  if (!['submit','status'].includes(command) || args.length !== 4) bad('invalid_arguments', '用法为 submit|status YYYY-MM-DD EP VERSION', 2);
  validateInput(slot, episode, version);
  const input = { slot, episode, version };
  if (command === 'status') return slotStatus(readGrant(home, slot), input, readTasks(paths), now);
  // A private grant survives a crash between authorizing a slot and waking the shared task control.
  return withTaskSubmissionLock(paths.controlPath, () => {
    let grant = readGrant(home, slot);
    const state = readTasks(paths);
    if (grant) return slotStatus(grant, input, state, now);
    if (state.tasks[slotTaskId(slot)]) bad('slot_conflict', '已有任务占用这个排期编号');
    const bounds = slotTime(project, slot);
    if (now < bounds.opensAt || now >= bounds.expiresAt) bad('outside_window', '当前不在这次排期的推送时间内', 3);
    const pdfSha256 = readyPodcastSlot(project, slot, episode, version);
    const recipient = pairedPodcastRecipient(readTaskJson(path.join(home, 'state', 'account.json'), null));
    if (!recipient) bad('owner_unavailable', '请先完成当前实例的微信配对');
    const previous = acceptedEpisodeTask(state, episode, version, pdfSha256);
    const uncertain = !previous && Object.values(state.tasks).find(t => {
      const pickup = t.podcast?.op === 'pickup', source = pickup ? t.podcast : t.podcast?.slot;
      if (source?.version !== version || (source.episode !== episode && source.pdfSha256 !== pdfSha256)) return false;
      if (pickup && ['queued', 'running', 'paused', 'waiting'].includes(t.status)) return true;
      return Object.values(t.events).some(e => e.delivery.requestPending || e.delivery.status === 'unknown' ||
        (pickup && e.kind === 'completed' && e.delivery.status !== 'withdrawn') ||
        e.delivery.parts?.some(p => ['wechat_accepted','unknown'].includes(p.status)));
    });
    const skipReason = previous ? 'already_delivered' : uncertain ? 'previous_partial_or_unknown' : null;
    grant = { ...input, ...bounds, pdfSha256, recipient, submittedAt: new Date(now).toISOString(), ...(skipReason ? { skipReason, previousTaskId: (previous || uncertain).id } : {}) };
    const file = slotFile(home, slot), temporary = file + '.' + randomUUID() + '.tmp';
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, JSON.stringify(grant) + '\n', { flag: 'wx', mode: 0o600 });
      fs.linkSync(temporary, file); // Even overlapping desktop processes cannot replace the accepted edition.
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return slotStatus(readGrant(home, slot), input, readTasks(paths), now);
    } finally { fs.rmSync(temporary, { force: true }); }
    if (!grant.skipReason) {
      const control = readTaskJson(paths.controlPath, { version: 1, requests: [] });
      if (control.version !== 1 || !Array.isArray(control.requests)) bad('invalid_control', '任务控制记录无效', 1);
      control.requests.push({ action: 'podcast-slot', taskId: slotTaskId(slot), requestId: slotTaskId(slot), requestedAt: grant.submittedAt });
      writeTaskJson(paths.controlPath, control);
    }
    return slotStatus(grant, input, state, now);
  });
}
// Only a grant in the bridge's private directory authorizes a scheduled task. A chat request never supplies its fields.
export function currentPodcastGrant(home, now) {
  const slot = beijingDate(now), grant = readGrant(home, slot);
  if (!grant || grant.slot !== slot || grant.skipReason || now < grant.opensAt || now >= grant.expiresAt) return null;
  validateInput(slot, grant.episode, grant.version);
  if (!checksum.test(grant.pdfSha256) || !checksum.test(grant.recipient)) return null;
  return grant;
}
