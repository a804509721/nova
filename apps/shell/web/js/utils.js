/* ===== 纯工具函数 ===== */
export function $(id){return document.getElementById(id)}

export function esc(s){return String(s||'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}

export const agentColor = id => ({codex:'a-codex',hermes:'a-hermes',deepseek:'a-deep',minimax:'a-mini',dsh:'a-dsh',openclawnode:'a-claw',ollama:'a-ollama',huoshan:'a-huo'}[id]||'a-other');

// agent 头像（微信群化：每个 agent 独立圆头像 + 颜色）；emoji 用对应模型特征，无匹配用首字符
export const agentAvatar = id => ({
  codex:'⎇', hermes:'Ψ', dsh:'◆', openclawnode:'⌂', deepseek:'◈', minimax:'✦', ollama:'●', huoshan:'◉', auto:'⚡',
  // 单执行器阶段的主力：Nova 内核原来落到 '?'，消息头一排问号很扎眼
  'nova-kernel':'N',
}[id]||'?');
export const agentAvatarClass = id => ({
  codex:'av-codex',hermes:'av-hermes',dsh:'av-dsh',openclawnode:'av-claw',
  deepseek:'av-deep',minimax:'av-mini',ollama:'av-ollama',huoshan:'av-huo',
  'nova-kernel':'av-deep',
}[id]||'av-other');

export function statusBadge(s){
  // 正常态（done / 未知）不挂徽章，只标异常态，避免列表满屏绿勾
  if(s==='running')return '<span class="sbadge run">●</span>';
  if(s==='failed')return '<span class="sbadge fail">✗</span>';
  if(s==='waiting')return '<span class="sbadge wait">⏳</span>';
  return '';
}

export function fmtSize(s){
  if(s>1048576)return (s/1048576).toFixed(1)+'M';
  if(s>1024)return (s/1024).toFixed(0)+'K';
  return s+'B';
}

export function fileIcon(e){
  if(e.dir)return '📁';
  const ext=(e.name||'').split('.').pop().toLowerCase();
  if(['png','jpg','jpeg','gif','webp','svg'].includes(ext))return '🖼';
  if(['zip','tar','gz','7z'].includes(ext))return '🗜';
  return '📄';
}

export function fmtTime(ts){
  const t=new Date(ts);
  return t.getHours().toString().padStart(2,'0')+':'+t.getMinutes().toString().padStart(2,'0');
}

export function modelName(models,id){
  if(id==='auto')return 'Nova 内核';
  return (models.find(mm=>mm.id===id)||{}).name||'';
}