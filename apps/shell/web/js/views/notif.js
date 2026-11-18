/* ===== 通知 ===== */
import { state, els } from '../state.js';
import { esc, fmtTime } from '../utils.js';
import { api } from '../api.js';
import { openConv } from './conv.js';
import { addErr } from './chat.js';

export async function loadNotifs(){
  const r=await api.notifications();state.notifs=await r;
  renderNotifs();
}

export function renderNotifs(){
  const unread=state.notifs.filter(n=>!n.read).length;
  els.notifBadge.style.display=unread?'flex':'none';
  els.notifBadge.textContent=unread>99?'99+':unread;
  if(!state.notifs.length){els.notifBody.innerHTML='<div class="empty" style="padding:30px"><span class="eico">🔔</span>暂无通知</div>';return}
  els.notifBody.innerHTML=state.notifs.map(n=>{
    const time=fmtTime(n.at);
    return `<div class="notif ${n.read?'':'unread'}" data-conv="${n.convId||''}"><div class="nt">${esc(n.title)}</div><div class="nb">${esc(n.body)}</div>
      <div class="na">${time}${n.convId?' · 点击查看会话':''}</div></div>`;
  }).join('');
  els.notifBody.querySelectorAll('.notif').forEach(el=>{
    el.onclick=()=>{
      const cid=el.dataset.conv;
      els.notifPanel.classList.remove('show');
      if(cid)openConv(cid);
      else addErr('该通知未关联会话');
    };
  });
  if(state.notifSwitch && ('Notification' in window) && Notification.permission==='granted'){
    const latest=state.notifs[0];
    if(latest&&!latest.seen){try{new Notification(latest.title,{body:latest.body});}catch{};latest.seen=true}
  }
}

export function initNotif(){
  els.notifBadge;
  document.getElementById('btnNotif').onclick=e=>{e.stopPropagation();els.notifPanel.classList.toggle('show')};
  document.addEventListener('click',e=>{if(!els.notifPanel.contains(e.target)&&e.target.id!=='btnNotif')els.notifPanel.classList.remove('show')});
  document.getElementById('clearNotif').onclick=async()=>{await api.readNotifications();loadNotifs()};
}