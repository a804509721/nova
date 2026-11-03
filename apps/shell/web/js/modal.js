/* ===== 通用弹窗 ===== */
import { state } from './state.js';
import { els } from './state.js';

export function openModal(title,bodyHTML,footHTML,onClose){
  els.modalTitle.textContent=title;
  els.modalBody.innerHTML=bodyHTML||'';
  els.modalFoot.innerHTML=footHTML||'';
  els.modalFoot.style.display=footHTML?'flex':'none';
  state.modalCloseCb=onClose||null;
  els.modal.classList.add('show');
}

export function closeModal(){
  els.modal.classList.remove('show');
  if(state.modalCloseCb){try{state.modalCloseCb()}catch{};state.modalCloseCb=null;}
  els.modalBody.innerHTML='';els.modalFoot.innerHTML='';
}

export function initModal(){
  els.modalClose.onclick=closeModal;
  els.modal.onclick=e=>{if(e.target.id==='modal')closeModal()};
}