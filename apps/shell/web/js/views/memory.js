/* ===== 记忆库 + 全局检索 ===== */
import { state, els } from '../state.js';
import { esc } from '../utils.js';
import { api } from '../api.js';
import { openConv } from './conv.js';
import { switchView } from './chat.js';

/* ===== 记忆库 ===== */
export async function loadMemory(){
  if(!els.memList) return;
  try{
    const list = await api.memory();
    renderMemory(list);
  }catch{ els.memList.innerHTML = '<div class="empty"><span class="eico">⚠️</span>记忆加载失败</div>'; }
}

function renderMemory(list){
  if(!list || !list.length){
    els.memList.innerHTML = '<div class="empty"><span class="eico">🧠</span>暂无记忆，添加一条常驻信息</div>';
    return;
  }
  els.memList.innerHTML = list.map(m => `
    <div class="mem-item" data-id="${esc(m.id)}">
      <div class="mem-text">${esc(m.text)}</div>
      <div class="mem-meta">
        <span class="mem-at">${esc(new Date(m.at).toLocaleString())}</span>
        ${m.source ? `<span class="mem-src" title="${esc(m.file || '')}">${esc(m.source)}</span>` : ''}
        ${m.readonly ? '<span class="mem-src">只读</span>' : `<button class="mem-del" data-del="${esc(m.id)}">✕ 删除</button>`}
      </div>
    </div>
  `).join('');
  els.memList.querySelectorAll('.mem-del').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.del;
      if(!confirm('删除这条记忆？')) return;
      try { await api.delMemory(id); loadMemory(); } catch {}
    };
  });
}

async function addMemory(){
  const v = (els.memInput.value || '').trim();
  if(!v) return;
  try{
    await api.addMemory(v);
    els.memInput.value = '';
    loadMemory();
  }catch{}
}

/* ===== 全局检索 ===== */
export async function searchGlobal(){
  if(!els.searchList) return;
  const q = (els.gSearch.value || '').trim();
  if(!q){ els.searchList.innerHTML = '<div class="empty"><span class="eico">🔍</span>输入关键字开始搜索</div>'; return; }
  try{
    const list = await api.search(q);
    renderSearch(list, q);
  }catch{ els.searchList.innerHTML = '<div class="empty"><span class="eico">⚠️</span>搜索失败</div>'; }
}

function renderSearch(list, q){
  if(!list || !list.length){
    els.searchList.innerHTML = '<div class="empty"><span class="eico">🔍</span>没有匹配「'+esc(q)+'」的消息</div>';
    return;
  }
  els.searchList.innerHTML = list.map(r => {
    const role = r.role === 'user' ? '👤 你' : '🤖 ' + esc(r.model || 'assistant');
    const time = esc(new Date(r.at).toLocaleString());
    const kw = q;
    let snip = esc(r.snippet || '');
    const re = new RegExp('(' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig');
    snip = snip.replace(re, '<mark>$1</mark>');
    return `
      <div class="search-item" data-conv="${esc(r.convId)}">
        <div class="search-head">
          <span class="search-title">${esc(r.convTitle || '会话')}</span>
          <span class="search-role">${role}</span>
          <span class="search-time">${time}</span>
        </div>
        <div class="search-snip">${snip}</div>
      </div>
    `;
  }).join('');
  els.searchList.querySelectorAll('.search-item').forEach(card => {
    card.onclick = () => {
      const cid = card.dataset.conv;
      if(cid) { openConv(cid); }
    };
  });
}

export function initMemory(){
  if(!els.memInput) return;
  els.memAdd.onclick = addMemory;
  els.memInput.addEventListener('keydown', e => {
    if(e.key === 'Enter'){ e.preventDefault(); addMemory(); }
  });
  els.gSearchBtn.onclick = searchGlobal;
  els.gSearch.addEventListener('keydown', e => {
    if(e.key === 'Enter'){ e.preventDefault(); searchGlobal(); }
  });
}
