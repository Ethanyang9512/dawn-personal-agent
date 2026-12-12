import { createHash } from 'node:crypto';

const operations = {
  produce: '制作播客短读', lookup: '展开播客原话', full: '领取播客全文', list: '查看播客目录', save: '收藏播客短读', pickup: '领取播客原版',
};
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw Object.assign(new Error(message), { code: 'PODCAST_REQUEST' }); };
const latest = '最近一期';
export function explicitPodcastSave(text) {
  return typeof text === 'string' && text.split(/[，,。；;\n]/u).some(part =>
    /(?:收藏|书签|(?:存|记|放|收).{0,16}(?:笔记|Obsidian)|bookmark|save)/iu.test(part) &&
    !/(?:不要|不用|先不|别|不想|不必|要不要|还没决定|是否|有没有|don't|do not|did you|have you).{0,18}(?:收藏|书签|存|记|放|收|bookmark|save)|(?:收藏|存|记|放|收|bookmark|save).{0,14}(?:了吗|了没|过吗|过没|没有|在哪|在哪里)/iu.test(part));
}
function field(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) fail(label + '为空、过长或含控制字符');
  return value.trim();
}
export function podcastCommand(op, selector, query, sourceId) {
  if (!Object.hasOwn(operations, op)) fail('播客入口支持 produce、lookup、full、save、list、pickup');
  const podcast = { op, sourceId: field(sourceId, '本轮微信消息', 500) };
  if (op !== 'list') {
    podcast.selector = field(selector || (op === 'produce' ? '' : latest), '节目名称或链接', 2000);
    if (op === 'pickup' && !/^\d{3,8}$/.test(podcast.selector)) fail('领取原版请给确切期号');
    // The host accepts public links and names. Files, interpreter options and URI schemes are never selectors.
    if (/^(?:[-.~\/\\]|[a-z][a-z0-9+.-]*:[^\s])/i.test(podcast.selector) && !/^https?:\/\//i.test(podcast.selector)) fail('请提供节目名、期号或公开节目链接');
    if (/^https?:/i.test(podcast.selector)) {
      let url; try { url = new URL(podcast.selector); } catch { fail('节目链接无效'); }
      if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) fail('请提供公开节目链接');
    }
  } else if (selector) fail('播客目录无需节目名');
  if (op === 'lookup') podcast.query = field(query, '要展开的主题', 400);
  else if (query) fail('本操作不接受查询词');
  const digest = hash(JSON.stringify(podcast));
  return { action: 'podcast', podcast, taskId: 'podcast-' + digest.slice(0, 24), requestId: 'podcast_' + digest };
}

const completion = t => Object.values(t.events).find(e => e.kind === 'completed' && e.inputRevision === t.completedRevision);
const acceptedPart = p => p.status === 'wechat_accepted' && p.messageId && !p.lastError && !p.requestPending;
const received = d => d?.parts?.filter(acceptedPart).length ?? d?.acceptedParts;
const terminal = status => ['withdrawn','partially_accepted','wechat_accepted'].includes(status);
function receiptStatus(d) {
  if (!terminal(d?.status)) return d?.status;
  const expected = {withdrawn:0, partially_accepted:1, wechat_accepted:2}[d.status];
  const parts = d.parts || [];
  if (d.requestPending || parts.some(p => p.requestPending || (p.status !== 'withdrawn' && !acceptedPart(p))) ||
      ((expected || parts.length) && (d.partCount !== 2 || parts.length !== 2)) ||
      (d.acceptedParts != null && d.acceptedParts !== expected) ||
      new Set(parts.filter(acceptedPart).map(p => p.messageId)).size !== expected) return 'unknown';
  return d.status;
}
export function podcastRecent(state) {
  const pickups = new Map();
  for (const t of Object.values(state.tasks)) {
    if (t.podcast?.op !== 'pickup' || t.status === 'cancelled') continue;
    const id = t.podcast.parentId, parent = state.tasks[id]?.podcastEdition;
    if (!parent || parent.episode !== t.podcast.episode || parent.version !== t.podcast.version) continue;
    const d = completion(t)?.delivery;
    const status = receiptStatus(d) || t.status;
    const previous = pickups.get(id);
    pickups.set(id,{pickup:status,pickupReason:d?.reason,pickedUp:previous?.pickedUp || status==='wechat_accepted'});
  }
  return Object.values(state.tasks).filter(t => t.podcast?.op === 'produce' && t.status === 'completed' && t.podcastEdition && t.completedRevision === t.inputRevision)
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
    .map(t => {
      const delivery = completion(t)?.delivery, pickup = pickups.get(t.id);
      const stopped = ['schedule_changed','owner_changed','artifact_unavailable','already_delivered'].find(x=>[t.slotStop,delivery?.reason].includes(x));
      const status = t.podcast.slot ? receiptStatus(delivery) : delivery?.status;
      const canPickup = !!t.podcast.slot && !stopped && terminal(status) &&
        (!pickup || terminal(pickup.pickup));
      return { id: t.id, ...t.podcastEdition, selector: t.podcast.selector, completedAt: t.completedAt,
        verifiedAt: t.resultArtifacts.find(a => a.name.endsWith('.pdf'))?.verifiedAt, enqueuedAt: delivery?.enqueuedAt,
        delivery: status, wechatAcceptedAt: status === 'wechat_accepted' ? delivery.updatedAt : null,
        reason: stopped || delivery?.reason || t.slotStop, scheduled: t.podcast.slot?.slot,
        ...pickup, canPickup, acceptedParts: received(delivery),
        parts: delivery?.partCount ?? (t.podcast.slot ? 2 : undefined) };
    });
}
function resolveEdition(selector, state) {
  const previous = state.tasks[selector];
  if (previous?.podcast?.parentId) selector = previous.podcast.parentId;
  const all = podcastRecent(state);
  if (selector === latest) {
    // Prefer a version the user could actually be referring to, including a recent follow-up about an older issue.
    const seen = Object.values(state.tasks).filter(t => t.podcast && t.status === 'completed')
      .flatMap(t => Object.values(t.events).filter(e => e.kind === 'completed' && (e.delivery.status === 'wechat_accepted' ||
        e.delivery.parts?.[0]?.status === 'wechat_accepted')).map(e => ({ id: t.podcast.parentId || t.id, at: e.delivery.updatedAt })))
      .sort((a, b) => b.at.localeCompare(a.at));
    for (const item of seen) { const edition = all.find(row => row.id === item.id); if (edition) return edition; }
    fail('还没有能从微信回执确认的最近一期。可以点名节目，或等短读发来。');
  }
  const needle = selector.toLowerCase();
  const exact = all.filter(row => [row.id, row.episode, row.title, row.selector].some(v => v?.toLowerCase() === needle));
  const matches = exact.length ? exact : all.filter(row => (row.show + ' ' + row.title).toLowerCase().includes(needle));
  if (!matches.length) fail('没有找到这期已完成的短读。可以先给节目链接或期名。');
  if (new Set(matches.map(row => row.episode)).size > 1) fail('这个名称对应多期节目，请给具体期名或引用要展开的那条导读。');
  return matches[0];
}

export function podcastDefinition(request, state) {
  const { op, selector, query, sourceId } = request.podcast || {};
  const verified = podcastCommand(op, selector, query, sourceId);
  if (verified.taskId !== request.taskId || verified.requestId !== request.requestId) fail('播客请求身份不一致');
  const podcast = verified.podcast;
  if (op === 'pickup') {
    const matches = podcastRecent(state).filter(row => row.scheduled && row.episode === selector);
    if (!matches.length) fail('没有这个期号的定期短读。发「播客进度」可查期号。');
    if (matches.length !== 1) fail('期号对应多个排期，请先核对日期和版本。');
    const edition = matches[0];
    if (!edition.canPickup) fail('排期或回执需要核对，本次未重复领取。');
    Object.assign(podcast, {parentId:edition.id,episode:edition.episode,version:edition.version});
  }
  if (['lookup', 'full', 'save'].includes(op)) {
    const edition = resolveEdition(selector, state);
    Object.assign(podcast, { parentId: edition.id, episode: edition.episode, version: edition.version,
      ...(edition.audioSha256 ? { audioSha256: edition.audioSha256 } : {}) });
  }
  return podcastTask(verified.taskId, podcast, operations[op], '办理本次用户点播，按同版音轨交付到当前微信', '微信消息 ' + sourceId);
}

export function podcastTask(id, podcast, title, scope, origin) {
  const { op } = podcast;
  const outputs = [{ name: '播客记录.json', format: 'json', minBytes: 2, audience: 'internal' }];
  if (op === 'produce' || op === 'pickup') outputs.push({ name: '国际播客短读.pdf', format: 'file', minBytes: 12 });
  if (op === 'full') outputs.push({ name: '播客全文.md', format: 'text', minBytes: 1 });
  if (op === 'lookup') outputs.push({ name: '原话与译文.md', format: 'text', minBytes: 1 });
  return { podcast, task: { id, title, objective: title, scope, origin, steps: [{ id: 'podcast-' + op, instruction: title, outputs }] } };
}

// These unambiguous shortcuts avoid a model turn. Other natural wording goes through normal chat and the same task CLI.
export function podcastIntent(input, reference) {
  const text = input.trim();
  let m;
  if (!reference && (m = /^(?:取|领取)播客\s*第?\s*(\d{1,8})\s*期?[。！!]?$/u.exec(text))) return {op:'pickup',selector:m[1].padStart(3,'0')};
  if (/^(?:(?:给我|帮我)?(?:挑|选)一[期集](?:(?:国际|英文)?播客)?)[。！!]?$/u.test(text)) return { op: 'produce', selector: '挑一期' };
  if ((m = /^(?:播客短读|点播播客)[\s：:]+(.+)$/u.exec(text))) return { op: 'produce', selector: m[1].trim() };
  if (/^https?:\/\/\S+$/i.test(text)) {
    try {
      const url = new URL(text);
      if ((url.hostname === 'podcasts.apple.com' && url.pathname.includes('/podcast/')) ||
        (url.hostname === 'open.spotify.com' && url.pathname.startsWith('/episode/')) ||
        ['pod.link', 'pca.st'].includes(url.hostname)) return { op: 'produce', selector: text };
    } catch { /* Other links are handled as ordinary chat. */ }
  }
  if (/^(?:播客目录|列出播客短读)[。！!]?$/u.test(text)) return { op: 'list' };
  if ((m = /^播客原话[\s：:]+(.+)$/u.exec(text))) return { op: 'lookup', selector: reference || latest, query: m[1].trim() };
  if ((m = /^播客全文(?:[\s：:]+(.+))?$/u.exec(text))) return { op: 'full', selector: m[1]?.trim() || reference || latest };
  if (text === '收藏这期播客' || text === '收藏这期短读') return { op: 'save', selector: reference || latest };
  if (reference) {
    if (/^(?:收藏|收藏这期|收藏一下|帮我收藏)[。！!]?$/u.test(text)) return { op: 'save', selector: reference };
    if (/^(?:给我|发我|看看|要|取)?(?:这期的?|这集的?)?(?:全文|全稿|完整译稿)[。！!]?$/u.test(text)) return { op: 'full', selector: reference };
    if ((m = /^(?:请|帮我)?把(.+?)(?:那段|这段)?展开(?:一下)?[。！!]?$/u.exec(text))) return { op: 'lookup', selector: reference, query: m[1] };
  }
  return null;
}
