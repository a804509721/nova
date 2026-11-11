/**
 * 设置 → 人设与记忆（SOUL.md / USER.md）。
 *
 * 这两个文件此前只能手动去 ~/.nova/ 里找——功能是有的，但没人知道。
 * 读完整内容（要编辑）、保存时体积限制 + .bak 备份 + 原子写（见后端 memory-files.js）。
 */
import { els } from '../../state.js';
import { api } from '../../api.js';
import { esc } from '../../utils.js';
import { addErr } from '../chat.js';
import { pageHead } from './shared.js';

export function identityPageHTML(){
  return pageHead('人设与记忆')+
    '<div class="card">'+
    '<div class="sub" style="margin-bottom:10px">这两个文件每轮对话都会带上：'+
    '<b>SOUL.md</b> 决定它怎么说话、什么不做（由你来写）；<b>USER.md</b> 记录关于你的长期偏好（你和 agent 都能往里加）。'+
    '项目内 <code>.nova/</code> 覆盖全局 <code>~/.nova/</code>——换项目可以换人格。</div>'+
    '<div class="mfield"><label>保存到</label><select id="idScope">'+
    '<option value="workspace">当前项目（.nova/，随项目走）</option>'+
    '<option value="global">全局（~/.nova/，所有项目生效）</option></select></div>'+
    '<div class="mfield"><label>SOUL.md —— 它是谁</label><textarea id="idSoul" rows="8" '+
    'placeholder="例：&#10;说话直接，不要客套。&#10;不确定就说不确定，不要编。&#10;删东西、发消息这类不可逆操作，先问我。"></textarea></div>'+
    '<div class="mfield"><label>USER.md —— 我是谁</label><textarea id="idUser" rows="8" '+
    'placeholder="例：&#10;提交信息用中文。&#10;不要动 vendor/。&#10;回答先给结论再给理由。"></textarea></div>'+
    '<button class="savebtn btn-primary" id="idSave">保存</button><span class="savemsg" id="idMsg" style="margin-left:10px;display:none">✓ 已保存</span>'+
    '<div class="sub" id="idPaths" style="margin-top:12px;color:var(--muted2);font-size:12px;line-height:1.7"></div>'+
    '</div>';
}

export async function bindIdentityPage(){
  let data=null;
  try{ data=await api.identity(); }catch(e){ addErr('读取失败：'+((e&&e.message)||e)); }
  els.settingsPage.innerHTML=identityPageHTML();
  const soul=document.getElementById('idSoul');
  const user=document.getElementById('idUser');
  const scope=document.getElementById('idScope');
  const paths=document.getElementById('idPaths');
  if(data&&data.content){
    soul.value=data.content.soul||'';
    user.value=data.content.user||'';
    scope.value=data.content.soulScope||'workspace';
    const p=data.paths||{};
    const line=(k,label)=>{
      const e=(p[k]||{});
      const ws=e.workspaceExists?'项目内（生效中）':(e.globalExists?'全局回落':'尚未创建');
      return label+'：<code>'+esc(e.workspace||'')+'</code> · '+ws;
    };
    paths.innerHTML=line('soul','SOUL')+'<br>'+line('user','USER');
  }
  document.getElementById('idSave').onclick=async()=>{
    const btn=document.getElementById('idSave');
    btn.disabled=true;
    try{
      const r=await api.saveIdentity({scope:scope.value, soul:soul.value, user:user.value});
      if(r&&r.ok){
        const m=document.getElementById('idMsg');
        m.style.display='inline';setTimeout(()=>{m.style.display='none';},2000);
        await bindIdentityPage();
      }else{
        addErr((r&&r.error)||'保存失败');
      }
    }catch(e){ addErr('保存失败：'+((e&&e.message)||e)); }
    finally{ const b2=document.getElementById('idSave'); if(b2)b2.disabled=false; }
  };
}
