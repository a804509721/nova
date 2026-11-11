/**
 * 设置 → 快照（列表 / 预览 / 回滚）。
 *
 * agent 第一次要改工作区时会自动打点；此前只能靠 agent 调工具看，界面上没有入口。
 * 回滚是破坏性操作：先预览（不写盘），再二次确认。
 */
import { els } from '../../state.js';
import { api } from '../../api.js';
import { esc, fmtTime } from '../../utils.js';
import { addErr } from '../chat.js';
import { pageHead } from './shared.js';

export function snapshotsPageHTML(items){
  const rows = (items && items.length) ? items.map(it=>{
    const kb = (Number(it.bytes)||0)/1024;
    return '<div class="gitem" data-id="'+esc(it.id)+'">'+
      '<div><b>'+esc(it.label||'（无标签）')+'</b> <span style="color:var(--muted2);font-size:11px">'+esc(it.id)+'</span></div>'+
      '<div style="color:var(--muted2);font-size:12px">'+it.files+' 个文件 · '+kb.toFixed(0)+'KB · '+esc(fmtTime(it.created))+
      (it.truncated?' · <span style="color:var(--warn)">已截断</span>':'')+'</div>'+
      '<div style="margin-top:6px;display:flex;gap:8px">'+
      '<button class="savebtn" data-prev="'+esc(it.id)+'">预览</button>'+
      '<button class="savebtn" data-apply="'+esc(it.id)+'" style="color:var(--danger)">回滚</button>'+
      '</div></div>';
  }).join('') : '<div class="sub" style="color:var(--muted2)">还没有快照。让 agent 改一次文件就会自动创建。</div>';
  return pageHead('快照')+
    '<div class="card">'+
    '<div class="sub" style="margin-bottom:10px">每次改动前自动打点，落在 <code>.nova/checkpoints/</code>（内容去重、跳过 .git/node_modules）。'+
    '<b>回滚前先点预览</b>——预览不写任何文件。</div>'+
    rows+
    '<div id="ckptMsg" class="sub" style="margin-top:12px;color:var(--muted);font-size:12px;line-height:1.7"></div>'+
    '</div>';
}

export async function bindSnapshotsPage(){
  let items=[];
  try{
    const r=await api.checkpoints();
    items=(r&&r.checkpoints)||[];
  }catch(e){ addErr('快照列表读取失败：'+((e&&e.message)||e)); }
  els.settingsPage.innerHTML=snapshotsPageHTML(items);
  const msg=document.getElementById('ckptMsg');

  document.querySelectorAll('[data-prev]').forEach(b=>b.onclick=async()=>{
    msg.textContent='预览中…';
    try{
      const p=await api.previewCheckpoint({id:b.dataset.prev});
      const parts=['快照 '+esc(p.checkpoint)+'：会还原 '+p.toRestore.length+' 个，删除 '+p.toDelete.length+' 个，'+p.unchanged+' 个本来就一致。'];
      if(p.truncated) parts.push('注意：打点时被上限截断过，只覆盖了一部分文件。');
      if(p.missingBlob&&p.missingBlob.length) parts.push('缺内容（无法还原）：'+p.missingBlob.slice(0,5).map(esc).join('、'));
      if(p.toRestore.length) parts.push('待还原：'+p.toRestore.slice(0,8).map(esc).join('、')+(p.toRestore.length>8?' …':''));
      msg.innerHTML=parts.join('<br>');
    }catch(e){ msg.textContent='预览失败：'+((e&&e.message)||e); }
  });

  document.querySelectorAll('[data-apply]').forEach(b=>b.onclick=async()=>{
    const id=b.dataset.apply;
    if(!confirm('真的回滚到 '+id+' ？\n\n当前这些文件的改动会被覆盖。')) return;
    msg.textContent='回滚中…';
    try{
      const r=await api.restoreCheckpoint({id, dryRun:false});
      if(r&&r.ok){
        msg.textContent='已回滚：写入 '+r.restored+' 个文件，删除 '+r.deleted+' 个。';
      }else{
        msg.textContent='回滚有错误：'+(((r&&r.errors)||[]).slice(0,3).join('；')||'未知');
      }
    }catch(e){ msg.textContent='回滚失败：'+((e&&e.message)||e); }
  });
}
