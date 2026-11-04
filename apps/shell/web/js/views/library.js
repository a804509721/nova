/* ===== 书架：独立阅读页（多书、章节目录、全屏阅读器）===== */
import { esc } from '../utils.js';

let curBook = null;      // 当前打开的书 id
let curTitle = '';
window.libraryInChapters = false;

const PALETTE = [
  ['#1a2a6c', '#b21f1f'],
  ['#0f2027', '#2c5364'],
  ['#42275a', '#734b6d'],
  ['#232526', '#414345'],
  ['#1f4037', '#99f2c8'],
  ['#2b5876', '#4e4376'],
  ['#3a1c71', '#d76d77'],
  ['#141e30', '#243b55'],
];

function coverColor(id){
  let h = 0;
  for(let i=0;i<String(id).length;i++) h = (h*31 + String(id).charCodeAt(i)) % 97;
  const p = PALETTE[h % PALETTE.length];
  return 'linear-gradient(135deg,' + p[0] + ',' + p[1] + ')';
}

const q = s => "'" + String(s||'').replace(/'/g, "\\'") + "'";

function word(t){ return (t||0) >= 1000 ? (Math.round(t/1000*10)/10) + 'k' : String(Math.round(t)||0); }

function head(title, left){
  return '<div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border);background:var(--bg2);position:sticky;top:0;z-index:5">'+
    (left || '<div style="width:28px"></div>')+
    '<div style="flex:1;text-align:center;font-size:16px;font-weight:800;color:var(--text)">'+title+'</div>'+
    '<button onclick="window.libraryBack()" style="width:28px;height:28px;border-radius:8px;border:none;background:var(--panel);color:var(--muted);font-size:15px;cursor:pointer" title="返回">‹</button>'+
  '</div>';
}

function backBtn(){
  return '<button onclick="window.libraryBack()" style="width:28px;height:28px;border-radius:8px;border:none;background:var(--panel);color:var(--text);font-size:16px;cursor:pointer">‹</button>';
}

/* ---- 书架视图 ---- */
export async function renderShelf(){
  const el = document.getElementById('viewLibrary');
  curBook = null; window.libraryInChapters = false;
  el.innerHTML = head('📚 书架') +
    '<div id="lfBody" style="padding:18px">'+
      '<div style="text-align:center;color:var(--muted);font-size:13px;padding:36px 0">加载中…</div>'+
    '</div>';
  const body = document.getElementById('lfBody');
  try{
    const r = await fetch('/api/library/books');
    const j = await r.json();
    const books = j.books || [];
    if(!books.length){
      body.innerHTML = '<div style="text-align:center;color:var(--muted);font-size:13px;padding:48px 20px;line-height:1.8">书架服务未配置或暂无书籍<br>在「设置 / 集成」或环境变量 <code>NOVA_BOOKSHELF_UPSTREAM</code> 配置书架上游后，书籍会出现在这里</div>';
      return;
    }
    const grid = '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px">'+
      books.map(b=>bookCard(b)).join('')+'</div>';
    body.innerHTML = grid +
      '<div style="margin-top:22px;font-size:11px;color:var(--muted);text-align:center">发现 '+books.length+' 本书 · 共 '+word(books.reduce((a,b)=>a+(b.words||0),0))+' 字</div>';
  }catch(e){
    body.innerHTML = '<div style="text-align:center;color:var(--muted);font-size:13px;padding:40px">书架加载失败（'+esc(e.message||'')+'）</div>';
  }
}

function bookCard(b){
  const gm = coverColor(b.id);
  return '<div onclick="window.libraryOpenBook('+q(b.id)+','+q(b.title||b.id)+')" style="background:var(--panel);border:1px solid var(--border);border-radius:14px;overflow:hidden;cursor:pointer;transition:transform .15s,border-color .15s;display:flex;flex-direction:column" onmouseover="this.style.transform=\'translateY(-3px)\';this.style.borderColor=\'rgba(var(--accentRGB),.5)\'" onmouseout="this.style.transform=\'\';this.style.borderColor=\'\'">'+
    '<div style="height:132px;background:'+gm+';display:flex;align-items:center;justify-content:center;position:relative">'+
      '<div style="font-size:44px;font-weight:800;color:#fff;text-shadow:0 2px 8px rgba(0,0,0,.4)">'+esc(String(b.title||'书')[0])+'</div>'+
    '</div>'+
    '<div style="padding:10px 12px">'+
      '<div style="font-size:13px;font-weight:700;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'+esc(b.title||b.id)+'</div>'+
      '<div style="font-size:11px;color:var(--muted);margin-top:4px">'+b.chapters+' 章 · '+word(b.words)+' 字</div>'+
    '</div>'+
  '</div>';
}

/* ---- 章节目录 ---- */
export async function libraryOpenBook(id, title){
  curBook = id; curTitle = title;
  const el = document.getElementById('viewLibrary');
  window.libraryInChapters = true;
  el.innerHTML = head(esc(title||'章节'), backBtn()) +
    '<div id="lfBody" style="padding:10px 14px"><div style="text-align:center;color:var(--muted);padding:30px">加载中…</div></div>';
  const body = document.getElementById('lfBody');
  try{
    const r = await fetch('/api/library/chapters?book='+encodeURIComponent(id));
    const j = await r.json();
    const chs = j.chapters || [];
    if(!chs.length){ body.innerHTML = '<div style="text-align:center;color:var(--muted);font-size:12px;padding:40px">（暂无章节）</div>'; return; }
    body.innerHTML = '<div style="display:flex;flex-direction:column;gap:8px;padding:6px 0">'+
      chs.map(chapterRow).join('')+'</div>';
  }catch(e){
    body.innerHTML = '<div style="text-align:center;color:var(--muted);font-size:13px;padding:40px">加载失败（'+esc(e.message||'')+'）</div>';
  }
}

function chapterRow(ch){
  return '<div onclick="window.libraryOpenChapter('+q(ch.path)+')" style="display:flex;align-items:center;gap:10px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px 12px;cursor:pointer;transition:background .15s,border-color .15s" onmouseover="this.style.background=\'var(--panel2)\';this.style.borderColor=\'rgba(var(--accentRGB),.5)\'" onmouseout="this.style.background=\'\';this.style.borderColor=\'\'">'+
    '<div style="width:30px;height:30px;border-radius:8px;background:var(--bg2);border:1px solid var(--border);display:flex;align-items:center;justify-content:center;font-size:13px;color:var(--accent);flex-shrink:0">📄</div>'+
    '<div style="flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'+esc(ch.name.replace(/\.(md|txt)$/i,''))+'</div>'+
    '<div style="font-size:11px;color:var(--muted);flex-shrink:0">'+word(ch.words)+' 字</div>'+
    '<div style="font-size:12px;color:var(--accent);flex-shrink:0">📖</div>'+
  '</div>';
}

/* ---- 阅读器（分页 + 左右翻页） ---- */
let rFont=17, rCur=0, rPages=[], rStage=null, rBlocks=[], rChapters=[], rCurPath='';

function parseMd(md){
  const lines=(String(md)||'').split('\n');
  const blocks=[];
  for(let i=0;i<lines.length;i++){
    const t=lines[i].replace(/\uFEFF/,'').trim();
    if(!t) continue;
    if(/^#{1,6}\s+/.test(t)){
      const lvl=t.indexOf(' ');
      const fs={1:rFont+6,2:rFont+3,3:rFont+1,4:rFont+1}[lvl]||rFont;
      blocks.push({type:'title',fs,text:t.replace(/^#+\s*/,''),gap:14});
    } else {
      blocks.push({type:'p',text:t,gap:Math.round(rFont*1.15)});
    }
  }
  return blocks;
}

function paginateBlocks(blocks, innerW, availH){
  const pages=[]; let cur=document.createElement('div'), curH=0;
  const meas=document.createElement('div');
  meas.style.cssText='position:fixed;visibility:hidden;top:0;left:0;width:'+innerW+'px;font-size:'+rFont+'px;line-height:1.95;text-align:justify;overflow-wrap:break-word;word-break:break-word;';
  document.body.appendChild(meas);
  const mk=(b)=>{ const e=document.createElement('div'); if(b.type==='title'){ e.style.cssText='font-weight:800;text-indent:0;letter-spacing:.5px;margin:0;font-size:'+b.fs+'px;'; } else { e.style.cssText='margin:0;text-indent:2em;'; } e.textContent=b.text; return e; };
  const pageCss='position:absolute;top:0;left:0;width:100%;height:100%;box-sizing:border-box;overflow:hidden;padding:16px 24px 44px;font-size:'+rFont+'px;line-height:1.95;color:#e9e7f1;text-align:justify;overflow-wrap:break-word;word-break:break-word;';
  for(const b of blocks){
    const sample=mk(b); meas.innerHTML=''; meas.appendChild(sample);
    const h=sample.offsetHeight + b.gap;
    if(curH>0 && curH+h>availH){ cur.style.cssText=pageCss; pages.push(cur); cur=document.createElement('div'); curH=0; }
    cur.appendChild(mk(b)); curH+=h;
  }
  if(cur.childNodes.length){ cur.style.cssText=pageCss; pages.push(cur); }
  meas.remove();
  return pages;
}

function rdRedraw(){
  const stage=rStage;
  const innerW=(stage.clientWidth||300)-48;
  const availH=(stage.clientHeight||500)-16-44;
  rPages=paginateBlocks(rBlocks, innerW, availH);
  stage.innerHTML='';
  rPages.forEach((p,i)=>{ stage.appendChild(p); });
  rCur=Math.min(rCur, Math.max(0,rPages.length-1));
  requestAnimationFrame(rdShow);
}

function rdShow(){
  const stage=rStage;
  Array.prototype.forEach.call(stage.children,(p,i)=>{
    p.style.transition='transform .22s ease';
    p.style.transform='translateX('+((i-rCur)*100)+'%)';
  });
  const pg=document.getElementById('rdPage'); if(pg) pg.textContent=(rPages.length?'第 '+(rCur+1)+' / '+rPages.length+' 页':'加载中');
  const pp=document.getElementById('rdPrev'), pn=document.getElementById('rdNext');
  if(pp) pp.style.visibility=rCur>0?'visible':'hidden';
  if(pn) pn.style.visibility=rCur<rPages.length-1?'visible':'hidden';
}

function rdGo(d){
  rCur=Math.max(0, Math.min(rPages.length-1, rCur+d));
  rdShow();
}

async function rdLoad(path){
  rCur=0;
  const body=document.getElementById('rdBody');
  const titleEl=document.getElementById('rdTitle');
  if(titleEl){
    const ci=rChapters.findIndex(c=>c.path===path);
    if(ci>=0){ titleEl.textContent=rChapters[ci].name.replace(/\.(md|txt)$/i,''); rCurPath=path; }
  }
  try{
    const rr=await fetch('/api/library/read?book='+encodeURIComponent(curBook)+'&path='+encodeURIComponent(path));
    const jj=await rr.json();
    if(jj&&jj.content){ rBlocks=parseMd(jj.content); rdRedraw(); }
    else if(body) body.textContent=(jj&&jj.error)?('读取失败：'+jj.error):'未读取到正文';
  }catch(e){
    if(body) body.textContent='读取失败：'+(e.message||'');
  }
}

export async function libraryOpenChapter(path){
  rCur=0;
  const shield=document.createElement('div');
  shield.id='readerShield';
  shield.style.cssText='position:fixed;top:0;left:0;right:0;bottom:0;z-index:9999;background:rgba(6,6,11,.96);display:flex;flex-direction:column;';
  shield.innerHTML=
    '<div style="flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:12px 14px;max-width:840px;width:100%;margin:0 auto;box-sizing:border-box">'+
      '<button id="rdBack" style="width:32px;height:32px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--text);font-size:16px;cursor:pointer;flex-shrink:0">‹</button>'+
      '<div id="rdTitle" style="flex:1;font-size:16px;font-weight:800;color:var(--text);overflow:hidden;white-space:nowrap;text-overflow:ellipsis">'+esc(curTitle||'')+'</div>'+
      '<button id="rdSmall" style="width:30px;height:30px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--text);font-size:13px;cursor:pointer">A−</button>'+
      '<button id="rdBig" style="width:30px;height:30px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--text);font-size:15px;cursor:pointer">A+</button>'+
    '</div>'+
    '<div id="rdStage" style="flex:1;position:relative;overflow:hidden;max-width:840px;width:100%;margin:0 auto;box-sizing:border-box" class="rdstage"></div>'+
    '<div id="rdBody" style="display:none"></div>'+
    '<div style="flex:0 0 auto;max-width:840px;width:100%;margin:0 auto;box-sizing:border-box;display:flex;align-items:center;gap:8px;padding:10px 14px 16px">'+
      '<button id="rdPrevCh" style="height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--muted);font-size:13px;cursor:pointer">‹ 上一章</button>'+
      '<button id="rdPrev" style="height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--accent);font-size:13px;cursor:pointer">◀ 上页</button>'+
      '<div id="rdPage" style="flex:1;text-align:center;font-size:12px;color:var(--muted);white-space:nowrap"></div>'+
      '<button id="rdNext" style="height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--accent);font-size:13px;cursor:pointer">下页 ▶</button>'+
      '<button id="rdNextCh" style="height:34px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel);color:var(--muted);font-size:13px;cursor:pointer">下一章 ›</button>'+
    '</div>';
  document.body.appendChild(shield);
  rStage=document.getElementById('rdStage');

  // 顶部返回
  document.getElementById('rdBack').onclick=window.libraryCloseReader;
  // 字号
  document.getElementById('rdSmall').onclick=()=>{ rFont=Math.max(14,rFont-2); rdRedraw(); };
  document.getElementById('rdBig').onclick=()=>{ rFont=Math.min(26,rFont+2); rdRedraw(); };
  // 翻页按钮
  document.getElementById('rdPrev').onclick=()=>rdGo(-1);
  document.getElementById('rdNext').onclick=()=>rdGo(1);
  // 章节切换
  document.getElementById('rdPrevCh').onclick=()=>rdCh(-1);
  document.getElementById('rdNextCh').onclick=()=>rdCh(1);
  // 左右边缘热区点击翻页
  rStage.addEventListener('click',(e)=>{
    const r=rStage.getBoundingClientRect();
    const x=e.clientX-r.left, w=r.width;
    if(x<w*0.22) rdGo(-1);
    else if(x>w*0.78) rdGo(1);
  });
  // 触摸滑动翻页
  let tx0=null, ty0=null;
  rStage.addEventListener('touchstart',(e)=>{ tx0=e.touches[0].clientX; ty0=e.touches[0].clientY; },{passive:true});
  rStage.addEventListener('touchend',(e)=>{
    if(tx0==null) return;
    const dx=e.changedTouches[0].clientX-tx0, dy=e.changedTouches[0].clientY-ty0;
    tx0=null; ty0=null;
    if(Math.abs(dx)>40 && Math.abs(dx)>Math.abs(dy)) rdGo(dx<0?1:-1);
  },{passive:true});

  // 章节列表 → 定位当前章的索引 ID（供上一章/下一章）
  try{
    const rc=await fetch('/api/library/chapters?book='+encodeURIComponent(curBook));
    const rj=await rc.json();
    rChapters=(rj.chapters||[]).filter(c=>c.path!==undefined);
  }catch(_e){ rChapters=[]; }

  rdLoad(path);
}

function rdCh(d){
  if(!rChapters.length) return;
  let ci=rChapters.findIndex(c=>c.path===rCurPath);
  if(ci<0) ci=rChapters.findIndex(c=>c.path===rCurPath);
  const ni=ci+d;
  if(ni>=0 && ni<rChapters.length){
    rCurPath=rChapters[ni].path;
    rdLoad(rCurPath);
  }
}

/* ---- 返回逻辑 ---- */
window.libraryCloseReader = () => { const s=document.getElementById('readerShield'); if(s)s.remove(); };

window.libraryBack = () => {
  const s=document.getElementById('readerShield');
  if(s){ s.remove(); return true; }          // 阅读器 → 章节
  if(window.libraryInChapters){ renderShelf(); return true; } // 章节 → 书架
  return false;                              // 书架 → 交给上级回聊天
};

window.libraryOpenBook = libraryOpenBook;
window.libraryOpenChapter = libraryOpenChapter;
window.libraryRenderShelf = renderShelf;