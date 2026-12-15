/* ===== 画布 / 看板（artifact）=====
 * 一轮对话产出的东西（看板、HTML 小工具、长文）存成产物，能反复打开、能改、能删。
 * 存储走 /api/artifacts（<dataDir>/artifacts/<convId>/<id>.json）。
 */
import { state, els } from '../state.js';
import { esc } from '../utils.js';
import { api } from '../api.js';
import { openModal, closeModal } from '../modal.js';

let current = null;       // 当前打开的 artifact
let list = [];

function convId() {
  return (state.currentConv && (state.currentConv.id || state.currentConv)) || (els.convList && els.convList.dataset.conv) || '';
}

const KIND_LABEL = { board: '看板', html: 'HTML', markdown: '长文' };

function boardHTML(board) {
  const cols = (board && board.columns) || [];
  return '<div class="cv-board">' + cols.map((c, ci) =>
    '<div class="cv-col" data-col="' + ci + '">' +
      '<div class="cv-colh">' + esc(c.title) + ' <span class="cv-n">' + c.cards.length + '</span></div>' +
      c.cards.map((card, ki) =>
        '<div class="cv-card" draggable="true" data-col="' + ci + '" data-card="' + ki + '">' + esc(card) +
        '<button class="cv-x" data-col="' + ci + '" data-card="' + ki + '" title="删除">×</button></div>').join('') +
      '<button class="cv-add" data-col="' + ci + '">＋ 加一张</button>' +
    '</div>').join('') + '</div>';
}

function renderOne(a) {
  const el = document.getElementById('cvStage');
  if (!el) return;
  if (!a) { el.innerHTML = '<div class="cv-empty">左边选一个画布，或者新建一个。</div>'; return; }
  if (a.kind === 'board') el.innerHTML = boardHTML(a.body);
  else if (a.kind === 'html') {
    el.innerHTML = '<iframe class="cv-frame" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"></iframe>';
    const f = el.querySelector('iframe');
    f.srcdoc = String(a.body || '');
  } else el.innerHTML = '<pre class="cv-md">' + esc(String(a.body || '')) + '</pre>';
}

async function openArtifact(id) {
  const a = await api.artifactGet(convId(), id);
  current = a;
  renderOne(a);
  document.querySelectorAll('.cv-item').forEach(x => x.classList.toggle('on', x.dataset.id === id));
  const t = document.getElementById('cvTitle');
  if (t) t.textContent = a.title || '未命名画布';
}

export async function loadCanvas() {
  const el = document.getElementById('cvList');
  if (!el) return;
  try { list = await api.artifacts(convId()); } catch { list = []; }
  if (!list.length) {
    el.innerHTML = '<div class="cv-empty">还没有画布。<br>让它生成一个：「把这段需求整理成看板」。</div>';
    renderOne(null); return;
  }
  el.innerHTML = list.map(a =>
    '<button class="cv-item' + (current && current.id === a.id ? ' on' : '') + '" data-id="' + a.id + '">' +
      '<span class="cv-kind">' + (KIND_LABEL[a.kind] || a.kind) + '</span>' +
      '<span class="cv-name">' + esc(a.title || '未命名') + '</span>' +
      (a.cards != null ? '<span class="cv-n">' + a.cards + '</span>' : '') +
    '</button>').join('');
  if (!current && list[0]) await openArtifact(list[0].id);
  else renderOne(current);
}

async function saveBoard(board, msg) {
  if (!current) return;
  try {
    const saved = await api.artifactSave({ convId: convId(), id: current.id, kind: 'board', title: current.title, body: board });
    current = saved;
    renderOne(saved);
    if (msg) flash(msg);
  } catch (e) { flash('保存失败：' + e.message, true); }
}

function flash(text, bad) {
  const el = document.getElementById('cvMsg');
  if (!el) return;
  el.textContent = text;
  el.className = 'cv-msg' + (bad ? ' bad' : '');
  clearTimeout(flash._t);
  flash._t = setTimeout(() => { el.textContent = ''; }, 2500);
}

function newCanvas() {
  const body =
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<input id="cvNewTitle" class="inp" placeholder="标题，例如：本周待办" style="flex:1;min-width:200px">' +
    '<select id="cvNewKind" class="inp"><option value="board">看板</option><option value="markdown">长文</option><option value="html">HTML</option></select>' +
    '</div>';
  openModal('新建画布', body, '<button class="btn" id="cvCancel" type="button">取消</button><button class="btn-primary" id="cvCreate" type="button">创建</button>');
  document.getElementById('cvCancel').onclick = closeModal;
  document.getElementById('cvCreate').onclick = async () => {
    const title = document.getElementById('cvNewTitle').value.trim() || '未命名画布';
    const kind = document.getElementById('cvNewKind').value;
    const bodyInit = kind === 'board'
      ? { columns: [{ title: '待办', cards: [] }, { title: '进行中', cards: [] }, { title: '完成', cards: [] }] }
      : '';
    try {
      const a = await api.artifactSave({ convId: convId(), kind, title, body: bodyInit });
      closeModal();
      current = a;
      await loadCanvas();
      await openArtifact(a.id);
    } catch (e) { flash('创建失败：' + e.message, true); }
  };
}

export function initCanvas() {
  const stage = document.getElementById('cvStage');
  const listEl = document.getElementById('cvList');
  const addBtn = document.getElementById('cvNew');
  if (addBtn) addBtn.onclick = newCanvas;
  // 产物落画布后由 ws.js 抛来事件：刷新列表、打开指定那块，并切到画布视图。
  // 这条监听与 DOM 是否在场无关，单独只绑一次（用独立标记，别跟 stage 的绑定混在一起）。
  if (!window.__novaArtifactOpenBound) {
    window.__novaArtifactOpenBound = true;
    window.addEventListener('nova-open-artifact', async (e) => {
      const id = e.detail && e.detail.id;
      if (!id) return;
      try { await loadCanvas(); await openArtifact(id); } catch {}
      window.dispatchEvent(new CustomEvent('nova-assistant-open', { detail: { view: 'Canvas' } }));
    });
  }
  if (!stage || stage.dataset.bound === '1') return;
  stage.dataset.bound = '1';

  if (listEl) listEl.addEventListener('click', (e) => {
    const item = e.target.closest('.cv-item');
    if (item) openArtifact(item.dataset.id);
  });

  // 加卡 / 删卡 / 拖拽换列
  stage.addEventListener('click', async (e) => {
    const add = e.target.closest('.cv-add');
    if (add) {
      const col = Number(add.dataset.col);
      const board = current && current.body;
      const cards = window.prompt('卡片内容');
      if (!cards) return;
      board.columns[col].cards.push(cards);
      await saveBoard(board, '已添加');
      return;
    }
    const del = e.target.closest('.cv-x');
    if (del) {
      const col = Number(del.dataset.col), idx = Number(del.dataset.card);
      const board = current && current.body;
      board.columns[col].cards.splice(idx, 1);
      await saveBoard(board, '已删除');
    }
  });

  stage.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.cv-card');
    if (!card) return;
    e.dataTransfer.setData('text/plain', card.dataset.col + ':' + card.dataset.card);
    card.classList.add('dragging');
  });
  stage.addEventListener('dragend', (e) => {
    const card = e.target.closest('.cv-card');
    if (card) card.classList.remove('dragging');
  });
  stage.addEventListener('dragover', (e) => {
    if (e.target.closest('.cv-col')) e.preventDefault();
  });
  stage.addEventListener('drop', async (e) => {
    const colEl = e.target.closest('.cv-col');
    if (!colEl || !current || current.kind !== 'board') return;
    e.preventDefault();
    const [fromCol, fromIdx] = (e.dataTransfer.getData('text/plain') || '').split(':').map(Number);
    const toCol = Number(colEl.dataset.col);
    const board = current.body;
    const [card] = board.columns[fromCol].cards.splice(fromIdx, 1);
    board.columns[toCol].cards.push(card);
    await saveBoard(board, '已移动');
  });
}