import { podcastRecent } from './podcast-request.mjs';

const reasons = {
  daily_budget:'当日主动额度不足', reply_budget:'本轮回复额度不足', proactive_window:'超过微信主动窗口',
  slot_expired:'排期已结束', quiet:'静默时段', artifact_unavailable:'文件需核对', already_delivered:'另有已受理版本',
  owner_changed:'绑定已变化', schedule_changed:'排期有变', budget:'额度不足', window:'等待微信窗口',
  retry:'等待重试', cooldown:'等待限流解除', busy:'等当前对话结束',
};
const short = text => String(text || '').replace(/\s+/g,' ').replaceAll('[[','［［').slice(0,36);

export function deliveryLines(self) {
  const lines=[];
  for (const type of ['digest','review']) {
    const item=self?.[type];
    if (!item?.date || !item.generatedAt) continue;
    const digest=type==='digest', d=item.delivery, group=d?.lastGroup;
    const name=item.date.slice(-5)+(digest?' 日报':' 周复盘');
    const current=group?.matchesCurrentArtifacts && !group.degraded && !d.mayPrecedeCurrentGeneration;
    let status;
    if (current && (digest?group.imagesAccepted:group.complete)) status='微信已受理'+(digest?'图片 2/2':'');
    else if (group?.degraded) status='投递有缺件，本版待核对';
    else if (group || d?.acceptedCount) {
      const images=new Set(group?.acceptedParts?.filter(x=>/^image:[12]$/.test(x))).size;
      status=(digest && images===1?'最近一组图片 1/2，':'')+'本版未确认';
    } else status=(item.outboxedAt?'已入箱':'已生成')+'，'+(reasons[item.waitReason] || '暂无受理回执');
    lines.push('• '+name+' · '+status);
  }
  return lines.join('\n');
}

export function automationLine(snapshot) {
  if (!snapshot) return '';
  if (!snapshot.running || snapshot.configError) return '• 提醒与监测的运行状态待核对';
  const config=snapshot.config, active=(config?.tasks || config?.automations || []).flatMap(task=>{
    const run=snapshot.tasks?.[task.id];
    if (!['active','pending'].includes(run?.lifecycle) || ['paused','cancelled'].includes(task.desiredState)) return [];
    const due=Date.parse(run.nextDueAt);
    const action=run.lifecycle==='pending' || run.health==='needs_attention'?'待核对':task.trigger.type==='poll'?'监测中':'提醒';
    const at=task.trigger.type!=='poll' && Number.isFinite(due)?new Date(due+8*3600e3).toISOString().slice(5,16).replace('T',' ')+' ':'';
    return [{due, text:at+action+' · '+short(task.name || task.title)}];
  }).sort((a,b)=>a.due-b.due);
  return active.length?'• '+active[0].text+(active.length>1?'，另有 '+(active.length-1)+' 项提醒或监测':''):'';
}

function receipt(row) {
  const count=row.acceptedParts, reason=reasons[row.reason];
  if (row.delivery==='wechat_accepted' && count===2 && row.parts===2) return '2/2';
  if (row.delivery==='unknown' || !row.delivery) return (count===1?'1/2，':'')+'回执未确认';
  if (row.delivery==='withdrawn') return (count || 0)+'/2，'+(reason || '已撤回');
  if (row.delivery==='partially_accepted') return count===1?'1/2，'+(reason || '部分受理'):'回执待核对';
  return [count===1?'1/2':null,reason || (row.delivery==='wechat_accepted'?'回执待核对':'待投递')].filter(Boolean).join('，');
}

// The scheduled event and a later on-demand pickup keep separate receipts.
export function podcastProgress(snapshot, {summary=false, since, now=Date.now(), episode} = {}) {
  const all=podcastRecent(snapshot).filter(r=>r.scheduled && (!episode || r.episode===episode) &&
    (since===undefined || (Date.parse(r.completedAt)>=since && Date.parse(r.completedAt)<=now)));
  const rows=all.slice(0,10), confirmed=rows.filter(r=>receipt(r)==='2/2');
  const gaps=rows.filter(r=>!confirmed.includes(r) && !r.pickedUp);
  const allowed=gaps.find(r=>r.canPickup && all.filter(x=>x.episode===r.episode).length===1);
  const pickup=r=>'另行领取'+(r.pickup==='wechat_accepted'?' 2/2':r.pickup==='blocked'?'受阻':reasons[r.pickupReason] || '待确认');
  const line=r=>r.episode+' · '+receipt(r)+(r.pickup?'，'+pickup(r):'')+' · '+short(r.title);
  if (since!==undefined) return gaps.map(line).join('\n');
  if (!rows.length) return '';
  const heading='定时播客最近做完 '+rows.length+' 期，微信完整受理 '+confirmed.length+' 期';
  if (summary) {
    const byStatus=new Map();
    for (const row of gaps) {
      const status=row.pickup?pickup(row):receipt(row);
      if (!byStatus.has(status)) byStatus.set(status,[]);
      byStatus.get(status).push(row.episode);
    }
    const missing=[...byStatus].slice(0,3).map(([status,ids])=>'  '+ids.join('、')+' · '+status);
    return ['• '+heading,...missing,gaps.length?'  发「播客进度」查期名和领取方式':''].filter(Boolean).join('\n');
  }
  return [heading+'（导读和 PDF）',...rows.map(line),allowed?'要原版可发「取播客 '+allowed.episode+'」。':''].filter(Boolean).join('\n');
}
