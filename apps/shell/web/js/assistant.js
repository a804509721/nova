/* ===== Nova 桌面助手 v4 —— 像人一样说话(气泡逐字吐) / 主对话@喊她干活 / 打开功能 / 画示意图 =====
 * 交互：
 *   - 点头像 = 互动撒娇（气泡说话 + 动作）
 *   - 主对话输入 @助手 xxx / @她 xxx / @nova xxx = 喊她干活，回答走头顶气泡逐字吐出
 *   - 她能：打开功能视图（open）、画 SVG 示意图（draw，逐笔动画）
 *   - window.novaAssistant.ask(text) 暴露给主对话 submit 拦截调用
 */
import { state } from './state.js';

/* 角色切换：两套形象都保留，素材同名不同目录。
 *   nova = 白发科幻装（原始素材，散在 /assets/assistant/ 根下）
 *   gray = 灰运动服（新，整套在 /assets/assistant/gray/，文件名 = 动作名）
 * 切换只改 localStorage 再刷新，不动其它逻辑。 */
const CHAR_KEY = 'nova.assistant.char';
let charId = 'nova';
try { charId = localStorage.getItem(CHAR_KEY) === 'gray' ? 'gray' : 'nova'; } catch (e) {}
const CHAR_ROOT = charId === 'gray' ? '/assets/assistant/gray' : '/assets/assistant';
const IMG = CHAR_ROOT + '/idle.webp';
/* 真动作素材 v5：全身立绘出片 → 透明动态 WebP
 * 体积控制：素材按「人物身高 480px」定（显示容器 176x240，2x DPR）；
 *   各动作宽高比不同（站姿 0.39 / 张开双臂 0.71），所以按统一高度缩放、各自裁剪，
 *   不能用统一裁剪框——否则窄动作一半像素是透明留白白烧流量
 * 加载策略：idle 是静态图（首屏立刻出），其余动作按需加载 + 空闲时偷偷预热，绝不阻塞首屏
 */
const VID_ACT = {
  stretch: { src:'/assets/assistant/stretch.webp', lines:['啊——伸个懒腰…','坐久了腰有点酸。','唔…舒服多了。'] },
  doze:    { src:'/assets/assistant/doze.webp',    lines:['Zzz…','（一点一点往下点）','唔…我没睡着，我醒着呢。'] },
  wave:    { src:'/assets/assistant/puppet_v2/wave_pose.webp', lines:[], hand:true },  // AI 真抬臂 pose + 掌部摆动
  think:   { src:'/assets/assistant/think.webp',   lines:['嗯…让我想想。','这里好像有点问题。','等一下，我在琢磨。'] },
  happy:   { src:'/assets/assistant/happy.webp',   lines:['耶！','心情好～','今天真顺利。'] },
  pat:     { src:'/assets/assistant/pat.webp',     lines:['唔…再摸一下也行。','嘿嘿，舒服。'] },
  angry:   { src:'/assets/assistant/angry.webp',   lines:['哼！不理你了。','生气中，别惹我。','你再说一遍试试？'] },
  shy:     { src:'/assets/assistant/shy.webp',     lines:['别、别看我…','脸好烫…','讨厌啦。'] },
  spin:    { src:'/assets/assistant/spin.webp',    lines:['转一圈～','看我裙子飞起来没。'] },
  fist:    { src:'/assets/assistant/fist.webp',    lines:['一套军体拳，活动活动筋骨。','哼，练练。','别惹我，我会打拳。'] },
  /* v6 新增：L0 状态联动三件套（品红 colorkey 管线出的全身透明 WebP） */
  type:     { src:'/assets/assistant/type.webp',     lines:[] },  // 工具调用陪跑，不抢话
  facepalm: { src:'/assets/assistant/facepalm.webp', lines:[] },  // 报错捂脸，不抢话
  // lean 不用视频：AI 出片总是把「凑近」理解成镜头推近→近景脚出画、抠图破碎。
  // 改纯 CSS 推近（.act-lean），轻、稳、无素材。
  /* 夸张大动作：身体动作走视频，陨石/传送光走 assistant_fx.js 粒子层 */
  dodge:  { src:'/assets/assistant/dodge.webp',  lines:['（蹲下抱头）有种不祥的预感…','躲一下！','啊——别砸我！'] },
  smash:  { src:'/assets/assistant/smash.webp',  lines:['看我一招！','嗨——！','接招！'] },
  blast:  { src:'/assets/assistant/blast.webp',  lines:['走你！','穿梭！','嗖——'] },
  /* 2026-11 网红手势舞：真视频逐帧动作（白底 H3 → 透明 WebP，非整图假动） */
  molu:    { src:'/assets/assistant/molu.webp',    lines:['在吗？我家门口新开了一朵茉莉～','开花～闻香～','这手势最近超火的，你也试试！'], dance:true },
  lanqiji: { src:'/assets/assistant/lanqiji.webp', lines:['不小心惹了上帝…','摊手、抱头、波浪～','一生颠沛流离，但舞还得跳。'], dance:true },
  /* 国风/非遗系列：团扇舞 + 四连（全身身段/道具，非手势舞） */
  pipa:     { src:'/assets/assistant/pipa.webp',     lines:['琵琶语～','团扇一转，就到了江南。'], dance:true },
  shanshen: { src:'/assets/assistant/shanshen.webp', lines:['闪！','身子一晃就到那边了。'], dance:true },
  langzi:   { src:'/assets/assistant/langzi.webp',   lines:['看我这脚！','浪子踢球～'], dance:true },
  gouxiong: { src:'/assets/assistant/gouxiong.webp', lines:['抖起来～','这叫狗熊哆嗦毛，非遗！'], dance:true },
  yaotou:   { src:'/assets/assistant/yaotou.webp',   lines:['摇啊摇～','摇头晃脑，解压。'], dance:true },
  /* 2026-12 关键帧管线：8 个完整全身姿势图交叉淡入合成，不做切层皮套，
     所以永远不会出现断肢/错层。生成脚本 tools/gen_kf.py + tools/mk_dance_webp.py */
  kemusan:  { src:'/assets/assistant/kemusan.webp',  lines:['科目三，走一个～','手花、顶胯、蝴蝶步，齐活！','这段我练了好久。'], dance:true },
};

/* 角色素材隔离，两个形象不能混用：
   - nova = 白发科幻装；动作素材散在根目录。kemusan 是灰运动服的，必须摘掉，
     否则默认角色跳网红舞会抽到它，白发跳着跳着变成另一个人。
   - gray = 灰运动服；动作素材统一在 gray/ 下，文件名 = 动作名。
   GRAY_READY = 新角色已经做好的动作；没做的直接摘掉，避免点了没反应或闪空白。 */
const GRAY_READY = new Set(['wave','think','happy','pat','angry','shy','fist','spin',
                            'stretch','doze','type','facepalm','dodge','smash']);
if (charId === 'gray') {
  for (const k in VID_ACT) {
    if (k === 'kemusan') continue;   // 科目三本来就是灰角色的，留在根目录
    if (GRAY_READY.has(k)) VID_ACT[k].src = CHAR_ROOT + '/' + k + '.webp';
    else delete VID_ACT[k];
  }
  // 手掌摆动层用的是 puppet_v2/wave_hand.webp（白发的手），gray 的 src 不含
  // wave_pose，setBody 里的 isWave 判定自然为 false，不需要额外开关。
} else {
  delete VID_ACT.kemusan;
}
const POS_KEY = 'nova.assistant.pos';
const CHATTER_KEY = 'nova.assistant.chatter';   // quiet | normal | chatty
const MOODS = ['idle','talk','think','happy','error','shy','wink','surprise'];
const POKES = [
  { m:'shy',      t:['哎呀，别突然戳我啦～','你、你干嘛啦！','脸、脸红了，不许看！'] },
  { m:'happy',    t:['嘿嘿，被你发现了～','来啦来啦，我在我在！','今天心情不错哦。'] },
  { m:'wink',     t:['（眨眼）嘻～','懂的都懂。','给你使个眼色 😉'] },
  { m:'surprise', t:['哇！吓我一跳！','嗯？怎么啦？','啊？你再说一遍？'] },
  { m:'think',    t:['让我想想你在干嘛…','你是不是又想让我干活？','嘁，我在思考人生。'] },
];

/* 待机小动作：没事干的时候自己动，不是一张图永远上下飘
 * 真动作（stretch/doze/fist，逐帧素材）权重最高，CSS 微动在全身像上不明显，降权 */
const ACT_DUR = {
  'glance-l':1500, 'glance-r':1500,
  stretch:4600, doze:4600, wave:3600, think:3600, happy:3600,
  pat:3600, angry:3600, shy:3600, spin:4200, fist:5300,
  type:4000, facepalm:3000,
  dodge:3600, smash:3600, blast:3200,
  sway:2800, tilt:2000, peek:2200, bounce:900, shiver:900,
};

/* ===== 性格：不同性格解锁不同动作和骚话 ===== */
const PERSONAS = {
  sweet: { label:'乖巧', hint:'听话、软软的',
    acts:{ happy:4, stretch:3, shy:3, think:2, wave:3 },
    say:{ smash:[], steal:[], fist:['我会一点点。'],
          done:['跑完了，你看看。'], fail:['没跑通，我在这儿陪你查。'] } },
  brat:  { label:'捣蛋', hint:'砸东西、抢鼠标',
    acts:{ angry:3, happy:3, spin:3, fist:3, stretch:2, doze:2 },
    say:{ smash:['哎呀，手滑了。','这个按钮看着就想砸。','碎了？没关系，我修好了。','咣——哦豁。'],
          steal:['鼠标我拿走了～','借用一下。','别动，这是我的了。','你的鼠标归我了。'],
          fist:['看好了，军体拳第一套！','谁不服？'],
          done:['跑完了，赏你的。','成了，别谢我。'], fail:['又炸了，不怪我。'] } },
  chuni: { label:'中二', hint:'念羞耻台词',
    acts:{ fist:4, think:3, spin:3, angry:2 },
    say:{ smash:['破碎吧，虚妄之物！','这一击，斩断因果。'],
          steal:['我的领域，不容侵犯。','退下。'],
          fist:['封印……解开了。','这具身体的极限，又近了一步。'],
          done:['此局，已成。','因果归位。'], fail:['因果……断了。'] } },
  lazy:  { label:'摸鱼', hint:'能躺绝不站',
    acts:{ doze:8, stretch:4, shy:2 },
    say:{ smash:[], steal:[], fist:['……好累，不想动。'],
          done:['……完事了，我接着躺。'], fail:['没成，别叫我。'] } },
};
const PERSONA_KEY = 'nova.assistant.persona';

/* 人格接缝：开场问候、连点彩蛋、性格档位台词都从这里取，
   同样可被 persona-core.json 覆盖——别再往函数体里写死中文。 */
const EXTRA = {
  greet:  ['我在这儿～'],
  click3: ['第 {n} 次戳我了！再戳真的要生气了（才怪）'],
  click5: ['第 5 次了！你是不是喜欢我呀～（脸红）'],
};


/* 主动说话的话池：分场景，避免一直复读同一句 */
const LINES = {
  away3:  ['还在吗？','人呢～我在这儿等半天了。','你忙你的，我不吵你。','要不要我帮你干点啥？','我在这儿待着，随叫随到。'],
  away8:  ['有点无聊了…','你已经好久没理我了。','要不我给你画个示意图解解闷？','我数了数，你走了好一会儿了。'],
  away20: ['我先眯一会儿…','你再不理我，我可要睡着了 Zzz','（趴下去了）'],
  back:   ['你回来啦！','哦，回来了～','刚走开那么久，我差点睡着。','欢迎回来，我在呢。'],
  idle:   ['Nova 画图的时候，我会跑进去陪着画。','有不懂的直接在对话里 @助手 喊我。','拖我到别的地方也行，顺手。','点我两下能调设置。','我这阵子学会画示意图了，要不要看看？','右键点我有个小菜单。','你忙你的，我在这儿看着。'],
  night:  ['这么晚还不睡？','夜里别熬太狠，明天还得干活。','安静点，我不吵你。'],
  noon:   ['吃饭了没？','中午了，去吃点东西吧。'],
  morning:['早啊～','新的一天，从一杯水开始。'],
  /* 跟主对话联动（L0 总线）：跑起来之后她说的话。
     短任务不说话，长任务最多两句——她存在感在于「对得上」，不在于「一直在响」。 */
  runWork: ['动手了，等会。','改着呢，别催。','我看它在改文件。'],
  runLong: ['还在跑，别急。','这个有点久，我先等着。','…跑得挺慢，我没走。'],
  runDone: ['跑完了，你看看。','完事了。','成了。'],
  runFail: ['这次没跑通。','报错了，你去看一眼。','没成，你看下原因。'],
};

let root, imgEl, bubbleEl, dotEl, podium, clickCount=0, lastRunning=null;
let busy=false, hideTimer=null, typeTimer=null, history=[];
let chatGhost=null, chatGhostTimer=null;   // 跑进对话里、俯身作画的小人
let inkLayer=null, pushTimer=null, lastTip=null;   // 落墨层 / 发力定时器 / 上一笔位置

/* 待机动作 / 视线 / 主动说话 / 交互 的状态 */
let actClass=null, actEndTimer=null, actNextTimer=null;
let lookRaf=0, speakSkip=null;
let chatter='normal', lastInteract=Date.now(), lastSpoke=Date.now(), lastKey=0;
let awaySaid={}, hiddenAt=0, menuEl=null, menuOpen=false;
let patTimer=null;
let waveAt=0, waveLeft=3;   // 悬停打招呼的节流：每 26 秒最多一次，一次会话最多 3 次
let persona='sweet';        // sweet | brat | chuni | lazy
/* L0 联动状态：runOn=主对话这一轮还在跑（true 时冻结待机小动作）
   runT0 本轮起始时刻 / runWatch 长跑陪伴定时器 / runTools 工具调用次数 */
let runOn=false, runT0=0, runWatch=[], runTools=0;

function pick(a){ return a[Math.floor(Math.random()*a.length)]; }
function token(){ return window.NOVA_TOKEN || (()=>{try{return localStorage.getItem('nova.token')||''}catch{return ''}})(); }

function setMood(next){
  if(!root) return;
  if(dotEl) dotEl.className='na-dot na-'+next;
  root.classList.remove(...MOODS.map(m=>'mood-'+m));
  root.classList.add('mood-'+next);
}

// 气泡逐字吐字（说话感），吐完可选回调；说话期间 mood=talk；再点一下直接看全文
function speak(text, done){
  if(!bubbleEl) return;
  clearTimeout(typeTimer);
  text = String(text||'');
  bubbleEl.textContent='';
  bubbleEl.classList.add('show');
  setMood('talk');
  let i=0, finished=false;
  const finish=()=>{
    if(finished) return;
    finished=true;
    bubbleEl.textContent=text;
    speakSkip=null;
    clearTimeout(typeTimer);
    typeTimer=setTimeout(()=>{
      bubbleEl.classList.remove('show');
      // 说完了回到「该有的样子」：还在跟对话陪跑就继续想事，否则回 idle。
      // （原来一律回 idle，一圈问候说完就把陪跑的 think 抹掉了）
      if(!busy && !chatGhost && root) setMood(runOn?'think':'idle');
    }, 4200);
    if(done) done();
  };
  speakSkip=()=>{ i=text.length; finish(); };
  const step=()=>{
    if(i>=text.length){ finish(); return; }
    bubbleEl.textContent+=text[i++];
    if(i%4===0 && window.__naRig) window.__naRig.pulse('nod', 0.5, 120);   // 说话局部点头，不动整图
    typeTimer=setTimeout(step, 42);
  };
  step();
}
function say(text){ speak(text); }

function onPoke(){
  clickCount++;
  stopAct();
  let r;
  if(clickCount===5) r={m:'shy',t:EXTRA.click5};
  else if(clickCount%3===0) r={m:'error',t:EXTRA.click3.map(s=>s.replace('{n}',clickCount))};
  else r=pick(POKES);
  setMood(r.m);
  speak(pick(r.t));
}

/* ===== 待机动作调度 ===== */
function wPick(arr){
  const total=arr.reduce((s,a)=>s+a.w,0);
  let r=Math.random()*total;
  for(const a of arr){ r-=a.w; if(r<=0) return a; }
  return arr[arr.length-1];
}
/* 当前性格的动作表（权重不同，乖巧多伸懒腰、摸鱼多打瞌睡、捣蛋多打拳） */
function actsOf(){
  const p = PERSONAS[persona] || PERSONAS.sweet;
  return Object.keys(p.acts).filter(n=>VID_ACT[n]).map(n=>({ n, w:p.acts[n], d:ACT_DUR[n]||2000 }));
}
function sayOf(kind){
  const p = PERSONAS[persona] || PERSONAS.sweet;
  const a = (p.say && p.say[kind]) || [];
  return a.length ? pick(a) : '';
}
// 人偶被顶栏眼睛按钮隐藏时，别再新建特效层/跑动作：CSS 虽然已经盖住视觉，
// 但 DOM 和定时器仍在堆，显示回来会一次性冒出来一堆残留特效。
function assistantHidden(){
  return document.body.classList.contains('assistant-hidden');
}
function canIdle(){
  // runOn：Nova 在对话里真干活的时候，别在她旁边伸懒腰打瞌睡——那是两套动作在抢注意力
  return !!root && !assistantHidden() && !chatGhost && !busy && !menuOpen && !runOn && !root.classList.contains('na-away');
}
/* 素材加载状态：requested=已发起请求，ready=已确认可渲染
   两个分开是因为「发起请求」不等于「能立刻显示」——首帧还没下载完就切 src，
   浏览器会先闪一下旧图。 */
const requested = new Set();
const ready = new Set([IMG]);
let preloadQueue = Object.keys(VID_ACT);
function lazyPreload(){
  const next = ()=>{
    if(!preloadQueue.length) return;
    const name = preloadQueue.shift();
    const v = VID_ACT[name];
    if(!v || requested.has(v.src)){ next(); return; }
    requested.add(v.src);
    const im = new Image();
    im.onload = ()=>{ ready.add(v.src); setTimeout(next, 900); };
    im.onerror = ()=>{ ready.add(v.src); setTimeout(next, 900); };
    im.src = v.src;
  };
  /* 首屏别抢带宽：等页面彻底静下来（load + 6 秒）再开始，
     之后每 900ms 预热门一个动作 —— 10 个动作约 9 秒铺完，
     这期间用户多半还在看首屏，等真播动作时早已就绪。 */
  const kick = ()=>{
    const go = ()=>setTimeout(next, 6000);
    if(document.readyState==='complete') go();
    else window.addEventListener('load', go, {once:true});
  };
  if(window.requestIdleCallback) requestIdleCallback(kick, {timeout:9000}); else kick();
}

/* 真动作要播了才立刻加载（用户点了立刻响应，不等预热队列） */
function ensureAct(name){
  const v = VID_ACT[name];
  if(!v || requested.has(v.src)) return;
  requested.add(v.src);
  const im = new Image();
  im.onload = ()=>{ ready.add(v.src); };
  im.onerror = ()=>{ ready.add(v.src); };
  im.src = v.src;
}

/* 已确认可用的素材地址。首帧播放时若还没下载完，
   直接换 src 会先闪一下旧图/空白，所以先等 onload。
   等待期间画面保持原样（idle 站姿），加载完再切——最多等一两百毫秒，无感。 */
function setBody(src, isVid){
  if(!root||!imgEl||!src) return;
  const apply=()=>{
    if(!root||!imgEl) return;
    if(isVid) root.classList.add('has-vid'); else root.classList.remove('has-vid');
    if(imgEl.getAttribute('src')!==src) imgEl.src=src;
    // WebGL 形变层：视频动作让位给 img，静态待机回到形变画布
    if(window.__naRig){
      window.__naRig.setVisible(!isVid);
      imgEl.style.visibility = isVid ? '' : 'hidden';
    }
    // 招手姿态：AI 抬臂 pose 显示时启动手掌局部摆动（不整图动）
    if(window.__naWave){
      const isWave = isVid && /wave_pose/.test(src);
      if(isWave){ root.classList.add('has-wave'); window.__naWave.start(2600); }
      else { root.classList.remove('has-wave'); window.__naWave.stop(); }
    }
    // 特效层：视频动作按名字触发粒子；非视频清掉
    if(window.__naFx){
      const act = root ? (root.className.match(/act-(dodge|smash|blast)/)||[])[1] : '';
      if(isVid && act) window.__naFx.play(act);
      else window.__naFx.stop();
    }
  };
  if(ready.has(src)){ apply(); return; }
  const im=new Image();
  im.onload=()=>{ ready.add(src); apply(); };
  im.onerror=()=>{ ready.add(src); apply(); };   // 加载失败也别卡住
  im.src=src;
}

/* 空闲时逐个预热真动作素材：不抢首屏带宽，用 requestIdleCallback 卡在浏览器空档 */
function clearAct(){
  if(actEndTimer){ clearTimeout(actEndTimer); actEndTimer=null; }
  if(!root){ actClass=null; return; }
  if(actClass){ root.classList.remove(actClass); actClass=null; }
  if(root.classList.contains('has-vid')) setBody(IMG, false);
}
function playAct(name, dur){
  if(!canIdle()) return;
  clearAct();
  actClass='act-'+name;
  root.classList.add(actClass);
  const v=VID_ACT[name];
  if(v){
    ensureAct(name);          // 立即加载这一个，不等预热队列
    setBody(v.src, true);
    if(v.lines && v.lines.length && Math.random()<0.34) setTimeout(()=>{ if(actClass==='act-'+name && canIdle()) speak(pick(v.lines)); }, 800);
  }
  if(actNextTimer){ clearTimeout(actNextTimer); actNextTimer=null; }
  actEndTimer=setTimeout(()=>{ clearAct(); scheduleAct(); }, dur);
}
/* 陪跑动作：Nova 真干活时（runOn=true）播，playAct 会被 canIdle 拦，所以单开一个。
   播完回到忙态站姿，不动 scheduleAct（那是空闲调度，跑完自会接上）。 */
let busyActTimer=null, lastBusyAct={};
function playBusyAct(name, dur){
  if(!root || !VID_ACT[name]) return;
  // 同一种动作 6 秒内别重播，防止工具连发时疯狂抽搐
  const now=Date.now();
  if(lastBusyAct[name] && now-lastBusyAct[name] < 6000) return;
  lastBusyAct[name]=now;
  if(busyActTimer){ clearTimeout(busyActTimer); busyActTimer=null; }
  clearAct();
  actClass='act-'+name;
  root.classList.add(actClass);
  ensureAct(name);
  setBody(VID_ACT[name].src, true);
  busyActTimer=setTimeout(()=>{ clearAct(); }, dur||4000);
}
function stopAct(){ clearAct(); scheduleAct(); }
function scheduleAct(){
  if(actNextTimer){ clearTimeout(actNextTimer); actNextTimer=null; }
  // 3~8 秒随机来一个，不规则才像活的
  actNextTimer=setTimeout(()=>{
    if(!canIdle()){ scheduleAct(); return; }
    // 捣蛋性格：闲着太久就来点坏事（砸东西 / 抢鼠标），而不是干站着
    if(persona==='brat' && Date.now()-lastInteract>26000 && !typingNow() && Math.random()<0.4){
      if(Math.random()<0.55) doSmash(); else doSteal();
      scheduleAct();
      return;
    }
    // 闲太久：只轻轻说一句，不再让整张立绘原地平移（那是贴纸感的主要来源）
    if(Date.now()-lastInteract > 45000 && Math.random()<0.35){
      if(Math.random()<0.5) speak(pick(['……','（踮脚看窗外）','好像有点安静。']));
      scheduleAct();
      return;
    }
    // 程序化玩法：只用「形变层+粒子」类，不带 rootAct 整体 transform 的（dance/yawn 那种）
    if(window.__naGames && Math.random()<0.22){
      const idleGames=['heart','shake','sing','coquette','think'];
      window.__naGames.play(pick(idleGames));
      scheduleAct();
      return;
    }
    // 偶尔主动招手：AI 真抬臂 pose + 手掌局部摆动，只动掌不动整图
    if(window.__naWave && Math.random()<0.12){
      playAct('wave', 2600);
      scheduleAct();
      return;
    }
    // WebGL 形变动作：零素材、随时可打断，和视频动作穿插更生活化
    if(window.__naRig && Math.random()<0.45){
      const acts=['nod','tilt','sway','bounce','hair','happy'];
      window.__naRig.act(acts[Math.floor(Math.random()*acts.length)]);
      scheduleAct();
      return;
    }
    const a=wPick(actsOf());
    playAct(a.n, a.d);
  }, 3000 + Math.random()*5000);
}

/* ===== 视线跟随：立绘朝鼠标方向轻挪，像在看你 ===== */
function trackPointer(e){
  if(!root || chatGhost || lookRaf) return;
  lookRaf=requestAnimationFrame(()=>{
    lookRaf=0;
    if(!imgEl) return;
    const r=root.getBoundingClientRect();
    if(!r.width) return;
    const cx=r.left+r.width/2, cy=r.top+r.height*0.32;
    const dx=e.clientX-cx, dy=e.clientY-cy;
    const d=Math.hypot(dx,dy)||1;
    const k=Math.min(6, d/45);
    root.style.setProperty('--gx', ((dx/d)*k).toFixed(1)+'px');
    root.style.setProperty('--gy', ((dy/d)*k*0.65).toFixed(1)+'px');
    if(window.__naRig && !root.classList.contains('has-vid')){
      window.__naRig.set('tilt', Math.max(-0.4, Math.min(0.4, (dx/d)*0.34)));
    }
  });
}

/* ===== 主动说话 ===== */
function typingNow(){
  const a=document.activeElement;
  const inField=a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable);
  return inField && (Date.now()-lastKey) < 12000;
}
function markInteract(){ lastInteract=Date.now(); awaySaid={}; }
function setChatter(mode){
  chatter = (mode==='quiet'||mode==='chatty') ? mode : 'normal';
  try{ localStorage.setItem(CHATTER_KEY, chatter); }catch{}
  const label={quiet:'安静',normal:'正常',chatty:'话痨'}[chatter];
  try{ if(menuEl) menuEl.querySelector('[data-act="chatter"]').textContent='主动说话：'+label; }catch{}
}
function chatterTick(){
  if(!root || document.hidden) return;
  if(busy || chatGhost || menuOpen || root.classList.contains('na-away')) return;
  if(bubbleEl && bubbleEl.classList.contains('show')) return;
  if(typingNow()) return;
  const gap=(Date.now()-lastSpoke)/1000;       // 距上次开口
  const idle=(Date.now()-lastInteract)/1000;   // 距用户上次操作
  const need = chatter==='chatty' ? 90 : chatter==='normal' ? 180 : 600;
  if(gap<need) return;

  // 久未操作：分档，一档只说一次（跨过高档时把低档一起标记，别回头补说）
  const mins=idle/60;
  if(mins>=20 && !awaySaid.a20){ awaySaid={a20:1,a8:1,a3:1}; speak(pick(LINES.away20)); lastSpoke=Date.now(); return; }
  if(chatter!=='quiet' && mins>=8 && !awaySaid.a8){ awaySaid={a8:1,a3:1}; speak(pick(LINES.away8)); lastSpoke=Date.now(); return; }
  if(chatter!=='quiet' && mins>=3 && !awaySaid.a3){ awaySaid.a3=1; speak(pick(LINES.away3)); lastSpoke=Date.now(); return; }

  if(idle<45 || chatter==='quiet') return;     // 用户刚活动过 / 安静档不闲聊

  const h=new Date().getHours();
  if(h>=0 && h<5 && Math.random()<0.5){ speak(pick(LINES.night)); lastSpoke=Date.now(); return; }
  if(h>=12 && h<14 && Math.random()<0.4){ speak(pick(LINES.noon)); lastSpoke=Date.now(); return; }
  if(h>=7 && h<10 && Math.random()<0.3){ speak(pick(LINES.morning)); lastSpoke=Date.now(); return; }
  speak(pick(LINES.idle));
  lastSpoke=Date.now();
}

/* 网红舞：两支随机挑，也可用 novaAssistant.dance('molu'|'lanqiji') 精确点名。
   放全局作用域，主菜单和 @ 唤起都能调。 */
function pickDance(){
  const names=['molu','lanqiji','kemusan'].filter(n=>VID_ACT[n]);
  if(!names.length){ speak('这个形象还没学舞呢～'); return; }
  const n=names[Math.floor(Math.random()*names.length)];
  stopAct(); playAct(n, 8000);
  if(window.__naFx) window.__naFx.play('note');
  speak({molu:'看我跳茉茉手势舞～',lanqiji:'来一段烂奇迹手势舞！',
         kemusan:'科目三，手花加蝴蝶步！'}[n]);
}
/* 国风/非遗舞：团扇 + 四连随机挑 */
function pickFolkDance(){
  const names=['pipa','shanshen','langzi','gouxiong','yaotou'].filter(n=>VID_ACT[n]);
  if(!names.length){ speak('国风舞还没给这个形象做～'); return; }
  const n=names[Math.floor(Math.random()*names.length)];
  stopAct(); playAct(n, 8000);
  if(window.__naFx) window.__naFx.play('petal');
  speak(({pipa:'琵琶语，团扇走一个～',shanshen:'看我的闪身步！',langzi:'浪子踢球，接招！',
          gouxiong:'狗熊哆嗦毛，抖起来～',yaotou:'摇头晃脑，解压！'})[n]);
}

/* ===== 小菜单（双击 / 右键）===== */
function buildMenu(){
  if(menuEl || !root) return;
  menuEl=document.createElement('div');
  menuEl.className='na-menu';
  menuEl.innerHTML=`
    <button data-act="persona">性格：${(PERSONAS[persona]||PERSONAS.sweet).label}</button>
    <button data-act="mischief">使个坏</button>
    <button data-act="chatter">主动说话：正常</button>
    <button data-act="draw">给我画一张</button>
    <button data-act="act">表演个动作</button>
    <button data-act="play">玩点花样 🎲</button>
    <button data-act="dance">💃 跳网红舞</button>
    <button data-act="folkdance">🏮 国风/非遗舞</button>
    <button data-act="switchchar">🔄 换个形象（当前：${charId === 'gray' ? '灰运动服' : '白发科幻'}）</button>
    <button data-act="settings">打开设置</button>
    <button data-act="bottom">消息回到底部</button>`;
  root.appendChild(menuEl);
  menuEl.addEventListener('pointerdown', e=>e.stopPropagation());
  menuEl.addEventListener('click', e=>{
    const b=e.target.closest('button[data-act]');
    if(!b) return;
    const act=b.getAttribute('data-act');
    closeMenu();
    if(act==='chatter'){
      const next={quiet:'normal',normal:'chatty',chatty:'quiet'}[chatter]||'normal';
      setChatter(next);
      speak('好，我' + ({quiet:'安静点',normal:'正常说话',chatty:'多念叨几句'}[chatter]) + '～');
    }
    else if(act==='draw'){ showDraw(''); speak('看好，我给你画一个～'); }
    else if(act==='act'){ const a=wPick(actsOf()); playAct(a.n,a.d); }
    else if(act==='play'){ openPlayMenu(b); }
    else if(act==='dance'){ pickDance(); }
    else if(act==='folkdance'){ pickFolkDance(); }
    else if(act==='switchchar'){
      const next = charId === 'gray' ? 'nova' : 'gray';
      try { localStorage.setItem(CHAR_KEY, next); } catch(e) {}
      speak(next === 'gray' ? '换个形象，灰运动服～' : '换回原来那个我～');
      setTimeout(()=>location.reload(), 420);
    }
    else if(act==='persona'){
      const ks=Object.keys(PERSONAS);
      persona=ks[(ks.indexOf(persona)+1)%ks.length];
      try{ localStorage.setItem(PERSONA_KEY, persona); }catch{}
      applyPersona();
      b.textContent='性格：'+PERSONAS[persona].label;
      speak({sweet:'好，我乖一点…',brat:'那我可不客气了啊。',chuni:'哼，我的真名，你记好了。',lazy:'……好，那我躺下了。'}[persona]||'好。');
      // 换性格立刻给个对应的动作，让人一眼看出区别
      const look={sweet:'wave',brat:'fist',chuni:'fist',lazy:'doze'}[persona];
      if(look && VID_ACT[look]) setTimeout(()=>playAct(look,5300), 520);
    }
    else if(act==='mischief'){
      // 手动使坏不受性格限制，否则体验不到
      if(Math.random()<0.55) doSmash(); else doSteal();
    }
    else if(act==='settings'){ openView('Settings'); }
    else if(act==='bottom'){
      try{
        const m=document.getElementById('msgs');
        if(m) m.scrollTo({top:m.scrollHeight, behavior:'smooth'});
        speak('拉到最新了～');
      }catch{}
    }
  });
}
/* 二级玩法菜单：程序化玩法一键触发 */
function openPlayMenu(anchorBtn){
  if(!window.__naGames){ speak('玩法还在加载，等一下下～'); return; }
  const list=window.__naGames.list;
  const LABEL={rps:'猜拳',dice:'掷骰子',coin:'抛硬币',dance:'跳舞',sing:'唱歌',heart:'比心',
               yawn:'打哈欠',shake:'甩头',angry:'生气',coquette:'撒娇',salute:'敬礼',think:'思考',cheer:'庆祝'};
  let pm=document.getElementById('naPlayMenu');
  if(!pm){
    pm=document.createElement('div'); pm.id='naPlayMenu'; pm.className='na-menu na-playmenu';
    root.appendChild(pm);
    pm.addEventListener('pointerdown', e=>e.stopPropagation());
    pm.addEventListener('click', e=>{
      const b=e.target.closest('button[data-game]');
      if(!b) return;
      e.stopPropagation();
      stopAct();
      window.__naGames.play(b.getAttribute('data-game'));
      closeMenu();
      pm.classList.remove('open');
    });
  }
  if(pm.dataset.built!=='1'){
    pm.innerHTML=list.map(g=>'<button data-game="'+g+'">'+(LABEL[g]||g)+'</button>').join('');
    pm.dataset.built='1';
  }
  const r=anchorBtn.getBoundingClientRect(), rr=root.getBoundingClientRect();
  pm.style.left=Math.max(4, Math.min(rr.width-4, r.left-rr.left+8))+'px';
  pm.style.top=(r.top-rr.top-8)+'px';
  pm.style.transformOrigin='left bottom';
  pm.classList.add('open');
  if(actNextTimer){ clearTimeout(actNextTimer); actNextTimer=null; }
} 
function openMenu(){
  buildMenu();
  if(!menuEl) return;
  setChatter(chatter);
  menuOpen=true;
  menuEl.classList.add('open');
  markInteract();
  if(actNextTimer){ clearTimeout(actNextTimer); actNextTimer=null; }
}
function closeMenu(){
  menuOpen=false;
  if(menuEl) menuEl.classList.remove('open');
  const pm=document.getElementById('naPlayMenu'); if(pm) pm.classList.remove('open');
  if(!actNextTimer) scheduleAct();
}

function build(){
  if(document.getElementById('novaAssistant')) return;
  root=document.createElement('div');
  root.id='novaAssistant';
  root.className='na-root mood-idle';
  root.innerHTML=`
    <div class="na-bubble" id="naBubble"></div>
    <div class="na-stage" id="naStage"></div>
    <div class="na-avatar" id="naAvatar" title="点我互动 · 主对话 @助手 喊我干活 · 拖我换位置">
      <span class="na-halo"></span>
      <img id="naImg" src="${IMG}" alt="助手" draggable="false" />
      <canvas id="naRig" width="360" height="480" aria-hidden="true"></canvas>
      <canvas id="naWave" width="360" height="480" aria-hidden="true"></canvas>
      <canvas id="naFx" width="360" height="480" aria-hidden="true"></canvas>
      <span class="na-dot na-idle" id="naDot"></span>
    </div>`;
  document.body.appendChild(root);
  imgEl=document.getElementById('naImg');
  bubbleEl=document.getElementById('naBubble');
  dotEl=document.getElementById('naDot');
  podium=document.getElementById('naStage');
  const avatar=document.getElementById('naAvatar');

  imgEl.onerror=()=>{ imgEl.style.opacity='0.25'; };
  /* 多图层皮套：头 / 双臂 / 底座各自独立变换（先皮套，失败退回形变层，再退回静态图） */
  const rigCanvas=document.getElementById('naRig');
  const mountRig=r=>{
    if(!r) return false;
    window.__naRig=r;
    if(root) root.classList.add('has-rig');
    if(imgEl) imgEl.style.visibility='hidden';
    return true;
  };
  /* 皮套降级链：v2 六层(带肘) → v1 四层 → WebGL 形变。
     v2/v1 的切片素材只有白发角色有，且 createPuppet 的 baseUrl 写死在各自模块里，
     灰角色加载它们必然串成白发。所以灰角色直接走最底层：用 gray/rig_master.webp
     做 WebGL 形变待机，动作仍走 gray/*.webp 视频（setBody 会临时隐藏皮套）。
     rig_master 是 768×1785 瘦长构图，形变引擎按 UV 分区、不依赖固定长宽比，可用。 */
  const fallbackRig = (opt) => import('./assistant_rig.js')
    .then(m=>m.createRig(rigCanvas, CHAR_ROOT + '/rig_master.webp', opt)).then(mountRig);
  if (charId === 'gray') {
    // 灰角色是马尾 + 768×1785 瘦长母版：关掉按白发两侧长发标定的发摆，
    // 并按母版真实宽高比 contain 显示（引擎内 uFitScale 自动算）。
    fallbackRig({ autoHair:false }).catch(e=>console.info('[nova] 灰角色形变层跳过:', e && e.message));
  } else {
    const fallbackV1 = () => import('./assistant_puppet.js')
      .then(m=>m.createPuppet(rigCanvas, '/assets/assistant/puppet'))
      .then(p=>{ if(p && mountRig(p)) return true; return fallbackRig(); });
    import('./assistant_puppet_v2.js').then(m=>m.createPuppet(rigCanvas))
      .then(p=>{ if(p && p.layerCount===6 && mountRig(p)) return true; return fallbackV1(); })
      .catch(e=>{ console.info('[nova] 皮套v2跳过，逐级降级:', e && e.message); return fallbackV1().catch(fallbackRig); });
  }
  /* 特效层：粒子覆盖（18 种），失败不影响视频动作 */
  /* 招手掌部摆动层：AI 抬臂 pose 的手掌绕腕关节摆，失败不影响其他动作 */
  import('./assistant_wave.js').then(m=>m.createWave(document.getElementById('naWave')))
    .then(w=>{ window.__naWave=w; })   // 必须等 Promise resolve，挂实例而非 Promise
    .catch(e=>console.info('[nova] 招手掌部层跳过:', e && e.message));
  import('./assistant_fx.js').then(m=>{
    window.__naFx = m.createFx(document.getElementById('naFx'));
    if(window.novaAssistant) window.novaAssistant.fxList = ()=>window.__naFx ? window.__naFx.list : [];
  }).catch(e=>console.info('[nova] 特效层跳过:', e && e.message));
  /* 程序化玩法包：猜拳/骰子/硬币/跳舞等，零素材，失败不影响主助手 */
  import('./assistant_games.js').then(m=>{
    window.__naGames = m.createGames({ speak, setMood, getRoot:()=>root });
    if(window.novaAssistant) window.novaAssistant.games = ()=>window.__naGames;
  }).catch(e=>console.info('[nova] 玩法包跳过:', e && e.message));
  /* 素材按需加载：不再一次性预载 10 个动作（那样首屏要拉 10MB）
     首屏只要 idle 静态图；其余动作等页面空了再逐个偷偷预热 */
  lazyPreload();

  // 拖动：按下头像启动，>5px 算拖动，否则算「点她」；长按 = 摸头
  let dragging=false, moved=false, sx=0, sy=0, ox=0, oy=0;
  let lastDragTalk=0;
  try{ const p=JSON.parse(localStorage.getItem(POS_KEY)||'null'); if(p&&typeof p.x==='number'){ root.style.left=p.x+'px'; root.style.top=p.y+'px'; root.style.right='auto'; root.style.bottom='auto'; } }catch{}
  try{ const c=localStorage.getItem(CHATTER_KEY); if(c) chatter=c; }catch{}
  try{ const pn=localStorage.getItem(PERSONA_KEY); if(pn && PERSONAS[pn]) persona=pn; }catch{}

  /* 右栏宽度（没开算 0）：立绘属于主内容区，贴边时要把这块让出去，
     否则打开运行面板后她就贴在计划/命令卡上，看起来是页面错位。 */
  const dockWidth = () => {
    if (!document.body.classList.contains('dock-open')) return 0;
    const d = document.querySelector('.dockhost');
    return (d && d.getBoundingClientRect().width) || 0;
  };
  // 右栏开合时重新贴边：没手动拖过的交给 CSS 的 right 偏移，拖过的按新边界收回来
  window.addEventListener('nova:dock', () => {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); } catch {}
    if (!p || typeof p.x !== 'number') return;
    const w = root.getBoundingClientRect().width || 150;
    const limit = window.innerWidth - w - 18 - dockWidth();
    if (p.x <= limit + 1) return;               // 已经在主内容区内，不动
    const nx = Math.max(18, limit);
    root.style.transition = 'left .28s cubic-bezier(.2,.8,.3,1)';
    root.style.left = nx + 'px';
    setTimeout(() => { if (root) root.style.transition = ''; }, 320);
    try { localStorage.setItem(POS_KEY, JSON.stringify({ x: nx, y: p.y || 0 })); } catch {}
  });

  avatar.addEventListener('pointerdown', e=>{
    if(e.button!==0 && e.pointerType==='mouse') return;
    dragging=true; moved=false; sx=e.clientX; sy=e.clientY;
    const r=root.getBoundingClientRect(); ox=r.left; oy=r.top;
    root.style.left=ox+'px'; root.style.top=oy+'px'; root.style.right='auto'; root.style.bottom='auto';
    avatar.setPointerCapture(e.pointerId);
    root.classList.add('na-dragging');
    markInteract();
    // 长按摸头：800ms 不动就算
    if(patTimer) clearTimeout(patTimer);
    patTimer=setTimeout(()=>{
      if(!dragging || moved) return;
      setMood('shy');
      root.classList.add('na-patted');
      setTimeout(()=>{ if(root) root.classList.remove('na-patted'); }, 1100);
      // 有 pat 素材就播真动作，没有就退回纯 CSS
      if(VID_ACT.pat) playAct('pat', ACT_DUR.pat);
      speak(pick(['摸头会长不高的…','唔…轻一点。','别摸啦，头发乱掉了。','嘿嘿，再摸一下也行。']));
      patTimer=null;
    }, 800);
  });
  window.addEventListener('pointermove', e=>{
    if(!dragging) return;
    const dx=e.clientX-sx, dy=e.clientY-sy;
    if(Math.abs(dx)+Math.abs(dy)>5){
      moved=true;
      if(patTimer){ clearTimeout(patTimer); patTimer=null; }
      // 跟手倾斜：被拎着甩的角度，最多 14 度
      const tilt=Math.max(-14, Math.min(14, dx*0.28));
      root.style.setProperty('--tilt', tilt.toFixed(1)+'deg');
      if(Date.now()-lastDragTalk>60000){
        lastDragTalk=Date.now();
        setMood('surprise');
        speak(pick(['哎哎哎，别拽我～','放我下来！','要搬我去哪儿呀？','晕了晕了…']));
      }
    }
    root.style.left=Math.max(0,Math.min(window.innerWidth-70,ox+dx))+'px';
    root.style.top=Math.max(0,Math.min(window.innerHeight-70,oy+dy))+'px';
  });
  window.addEventListener('pointerup', ()=>{
    if(!dragging) return;
    dragging=false; root.classList.remove('na-dragging');
    if(patTimer){ clearTimeout(patTimer); patTimer=null; }
    if(moved){
      // 松手：角度回正 + 落地弹跳
      root.style.setProperty('--tilt','0deg');
      root.classList.add('na-landing');
      setTimeout(()=>{ if(root) root.classList.remove('na-landing'); }, 660);
      // 松手贴边：就近吸附左右，别停在屏幕中间挡事
      const w=root.getBoundingClientRect().width||150;
      const curX=parseFloat(root.style.left)||0;
      const snapX = curX + w/2 < window.innerWidth/2 ? 18 : Math.max(18, window.innerWidth - w - 18 - dockWidth());
      root.style.transition='left .28s cubic-bezier(.2,.8,.3,1)';
      root.style.left=snapX+'px';
      setTimeout(()=>{ if(root) root.style.transition=''; }, 320);
      try{ localStorage.setItem(POS_KEY, JSON.stringify({x:snapX,y:parseFloat(root.style.top)||0})); }catch{}
      markInteract();
    }else{
      if(speakSkip) speakSkip();      // 正在吐字 → 先看全文
      else onPoke();
    }
  });

  // 双击 / 右键 = 小菜单
  avatar.addEventListener('dblclick', e=>{
    e.preventDefault();
    openMenu();
  });
  avatar.addEventListener('contextmenu', e=>{ e.preventDefault(); e.stopPropagation(); openMenu(); });
  // 悬停：鼠标靠过来就抬手打个招呼（限流，别划过去一次就挥一次）
  avatar.addEventListener('pointerenter', ()=>{
    markInteract();
    const now=Date.now();
    if(waveLeft>0 && now-waveAt>26000 && canIdle()){
      waveLeft--; waveAt=now;
      playAct('wave', 5300);
    } else stopAct();
  });
  avatar.addEventListener('pointerleave', ()=>{ if(!menuOpen) scheduleAct(); });
  // 打字/点击都算"用户在活动"，别在她打字时插话
  window.addEventListener('keydown', ()=>{ lastKey=Date.now(); markInteract(); });
  window.addEventListener('pointerdown', e=>{
    markInteract();
    if(menuOpen && menuEl && !menuEl.contains(e.target)) closeMenu();
  }, true);

  setMood('idle');
}

// ===== 动作执行 =====
/* ===== 性格外观：换性格时给人加一层气质色 ===== */
function applyPersona(){
  if(!root) return;
  root.classList.remove('persona-sweet','persona-brat','persona-chuni','persona-lazy');
  root.classList.add('persona-'+persona);
  if(menuEl){
    const b=menuEl.querySelector('button[data-act="persona"]');
    if(b) b.textContent='性格：'+((PERSONAS[persona]||PERSONAS.sweet).label);
  }
}

/* ===== 使坏 1：把界面上一个方块砸碎 ===== */
let smashBusy=false;

function pickSmashTarget(){
  const ok=(el)=>{
    if(el.closest('#novaAssistant')) return false;
    if(el.closest('.na-smash-layer')) return false;
    if(el.classList.contains('typing')) return false;
    if(/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return false;
    if(el.querySelector('input, textarea, select')) return false;
    if(el.disabled) return false;
    const r=el.getBoundingClientRect();
    if(r.width<70 || r.height<26) return false;
    if(r.bottom<40 || r.top>innerHeight-40) return false;
    if(r.width*r.height > innerWidth*innerHeight*0.45) return false;
    const st=getComputedStyle(el);
    if(st.visibility==='hidden' || st.display==='none' || parseFloat(st.opacity)<0.4) return false;
    return true;
  };
  // 优先砸聊天气泡（屏幕上最显眼的东西），没有才退到其他方块
  const msgs=[...document.querySelectorAll('.msg')].filter(ok);
  if(msgs.length) return pick(msgs);
  const others=[...document.querySelectorAll('.nx-card, .nx-panel, button')].filter(ok);
  return others.length ? pick(others) : null;
}

/* 把元素 clone 成 3x3 九块斜切碎片，各飞各的；原元素先隐藏，2.4 秒后原地复原 */
function shatter(el){
  if(!el || !el.parentNode) return false;
  const r=el.getBoundingClientRect();
  if(!r.width || !r.height) return false;
  const layer=document.createElement('div');
  layer.className='na-smash-layer';

  // 4x4 顶点网格，内部顶点随机扰动，相邻碎片共用顶点 → 拼起来严丝合缝，看起来像玻璃渣
  const N=3, G=N+1, J=5;
  const gx=[], gy=[];
  for(let j=0;j<G;j++){
    gx[j]=[]; gy[j]=[];
    for(let i=0;i<G;i++){
      const edge=(i===0||i===N||j===0||j===N);
      gx[j][i]=i*(100/N) + (edge?0:(Math.random()*J*2-J));
      gy[j][i]=j*(100/N) + (edge?0:(Math.random()*J*2-J));
    }
  }

  for(let j=0;j<N;j++){
    for(let i=0;i<N;i++){
      const sh=el.cloneNode(true);
      sh.removeAttribute('id');
      sh.querySelectorAll('[id]').forEach(n=>n.removeAttribute('id'));
      sh.classList.add('na-shard');
      const poly=[
        [gx[j][i],   gy[j][i]  ],
        [gx[j][i+1], gy[j][i+1]],
        [gx[j+1][i+1], gy[j+1][i+1]],
        [gx[j+1][i],   gy[j+1][i]  ],
      ].map(pt=>pt[0].toFixed(1)+'% '+pt[1].toFixed(1)+'%').join(',');
      const cs=sh.style;
      cs.position='fixed'; cs.left=r.left+'px'; cs.top=r.top+'px';
      cs.width=r.width+'px'; cs.height=r.height+'px';
      cs.maxWidth='none'; cs.minWidth='0'; cs.margin='0'; cs.zIndex='9990';
      cs.clipPath='polygon('+poly+')';
      cs.transformOrigin='50% 50%';
      cs.pointerEvents='none';
      // 离中心越远飞得越开，中间那块先掉
      const cx=i-N/2+0.5, cy=j-N/2+0.5;
      const dist=Math.hypot(cx,cy)||1;
      cs.setProperty('--dx', ((cx*62) + (Math.random()*40-20)).toFixed(0)+'px');
      cs.setProperty('--dy', ((cy*30) - 46 - Math.abs(cx)*10).toFixed(0)+'px');
      cs.setProperty('--rot', ((cx*26) + (Math.random()*30-15)).toFixed(0)+'deg');
      cs.setProperty('--d', Math.round(dist*55)+'ms');
      layer.appendChild(sh);
    }
  }

  // 冲击波
  const wave=document.createElement('div');
  wave.className='na-smash-wave';
  wave.style.left=(r.left+r.width/2)+'px';
  wave.style.top =(r.top+r.height/2)+'px';
  wave.style.width =(r.width*1.06)+'px';
  wave.style.height=(r.height*2.0+30)+'px';
  layer.appendChild(wave);

  document.body.appendChild(layer);
  document.body.classList.add('na-quake');
  setTimeout(()=>document.body.classList.remove('na-quake'), 340);

  const prevVis=el.style.visibility;
  el.style.visibility='hidden';
  setTimeout(()=>{
    layer.remove();
    if(el.parentNode){
      el.style.visibility=prevVis;
      el.classList.add('na-repaired');
      setTimeout(()=>el.classList.remove('na-repaired'), 520);
    }
  }, 2400);
  return true;
}

function doSmash(){
  if(smashBusy || !root || assistantHidden()) return;
  const t=pickSmashTarget();
  if(!t){ speak('这儿没东西可砸…'); return; }
  smashBusy=true;
  setMood('error');
  playAct('fist', 1500);                 // 出拳那一段
  setTimeout(()=>{ shatter(t); }, 430);  // 拳头到位的瞬间碎
  const s=sayOf('smash');
  setTimeout(()=>{ speak(s || '咣——'); }, 520);
  setTimeout(()=>{ smashBusy=false; setMood('idle'); }, 2600);
}

/* ===== 使坏 2：抢鼠标 ===== */
let stealBusy=false, fakeCursor=null;
const cursorAt={ x: Math.round(innerWidth*0.62), y: Math.round(innerHeight*0.5) };

function doSteal(){
  if(stealBusy || !root || assistantHidden()) return;
  stealBusy=true;
  const el=document.createElement('div');
  el.className='na-fake-cursor';
  el.innerHTML='<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 2 L5 19.2 L9.6 14.6 L12.6 21 L15.7 19.5 L12.7 13.3 L19.2 13.1 Z" fill="#fff" stroke="#12161c" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  el.style.left=cursorAt.x+'px';
  el.style.top =cursorAt.y+'px';
  document.body.appendChild(el);
  fakeCursor=el;
  document.documentElement.classList.add('na-stealing');   // 真光标藏起来
  setMood('wink');
  speak(sayOf('steal') || '鼠标我拿走了～');

  // 沿一条弧线被拽到左下角
  const sx=cursorAt.x, sy=cursorAt.y;
  const cx=innerWidth*0.74, cy=innerHeight*0.12;
  const ex=innerWidth*0.16, ey=innerHeight*0.80;
  const t0=performance.now(), DUR=1400;
  const step=(now)=>{
    if(!fakeCursor) return;
    const p=Math.min(1,(now-t0)/DUR);
    const e=1-Math.pow(1-p,2.2);
    const x=(1-e)*(1-e)*sx + 2*(1-e)*e*cx + e*e*ex;
    const y=(1-e)*(1-e)*sy + 2*(1-e)*e*cy + e*e*ey;
    el.style.left=x+'px'; el.style.top=y+'px';
    el.style.transform=`rotate(${(-14*Math.sin(p*Math.PI*3)).toFixed(1)}deg)`;
    if(p<1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);

  const giveBack=()=>{
    window.removeEventListener('keydown', giveBack, true);
    if(!fakeCursor) return;
    const e2=fakeCursor; fakeCursor=null;
    document.documentElement.classList.remove('na-stealing');
    e2.style.transition='left .34s cubic-bezier(.3,.9,.3,1), top .34s cubic-bezier(.3,.9,.3,1), opacity .3s ease';
    e2.style.left=cursorAt.x+'px'; e2.style.top=cursorAt.y+'px'; e2.style.opacity='0';
    setTimeout(()=>e2.remove(), 380);
    stealBusy=false;
    setMood('idle');
  };
  window.addEventListener('keydown', giveBack, true);   // 按任意键立刻还
  setTimeout(giveBack, 2300);
}

function sanitizeSvg(src){
  let s=String(src||'').trim();
  s=s.replace(/```[a-z]*/gi,'').replace(/```/g,'').trim();
  if(!/^<svg[\s>]/i.test(s)) return null;
  try{
    const doc=new DOMParser().parseFromString(s,'image/svg+xml');
    if(doc.querySelector('parsererror')) return null;
    const svg=doc.documentElement;
    const BAD=new Set(['script','foreignobject','iframe','object','embed','animate','set']);
    [...svg.querySelectorAll('*')].forEach(n=>{
      if(BAD.has(n.tagName.toLowerCase())){n.remove();return;}
      [...n.attributes].forEach(a=>{
        const k=a.name.toLowerCase();
        if(k.startsWith('on')||((k==='href'||k==='xlink:href')&&/javascript|data:text\/html/i.test(a.value))) n.removeAttribute(a.name);
      });
    });
    if(!svg.getAttribute('xmlns')) svg.setAttribute('xmlns','http://www.w3.org/2000/svg');
    return new XMLSerializer().serializeToString(svg);
  }catch{ return null; }
}

function showDraw(svgSrc){
  const clean=sanitizeSvg(svgSrc);
  podium.innerHTML='';
  if(!clean){
    podium.innerHTML=`<svg viewBox="0 0 400 240" xmlns="http://www.w3.org/2000/svg">
      <rect x="20" y="20" width="360" height="200" rx="14" fill="#0d1b2a" stroke="#5ce0ff" stroke-width="2"/>
      <circle cx="200" cy="96" r="30" fill="none" stroke="#5ce0ff" stroke-width="3"/>
      <line x1="200" y1="126" x2="200" y2="180" stroke="#2f7ef7" stroke-width="3"/>
      <text x="200" y="208" fill="#dceaf7" font-size="15" text-anchor="middle">示意图没画好，我重来</text>
    </svg>`;
  }else{
    podium.innerHTML=clean;
  }
  podium.classList.add('open');
  requestAnimationFrame(()=>{
    const svg=podium.querySelector('svg'); if(!svg) return;
    svg.setAttribute('preserveAspectRatio','xMidYMid meet');
    svg.querySelectorAll('path,line,polyline,polygon,rect,circle,ellipse').forEach((el,i)=>{
      try{
        const len=el.getTotalLength?el.getTotalLength():300;
        el.style.strokeDasharray=len; el.style.strokeDashoffset=len;
        el.style.transition=`stroke-dashoffset ${Math.min(1.1,0.35+len/400)}s ease ${i*0.09}s`;
        requestAnimationFrame(()=>{ el.style.strokeDashoffset='0'; });
      }catch{}
    });
  });
  setTimeout(()=>podium.classList.remove('open'), 14000);
}

function viewLabel(v){
  return ({Chat:'对话',Tasks:'任务',Files:'文件',Library:'书架',Apps:'应用',Settings:'设置',Memory:'记忆',Skills:'技能',Mcp:'MCP',Usage:'用量',Canvas:'画布',Events:'事件',Runtime:'运行',Channels:'渠道'})[v]||v;
}
function openView(name){
  const VIEWS=['Chat','Tasks','Files','Library','Apps','Settings','Memory','Skills','Mcp','Usage','Canvas','Events','Runtime','Channels'];
  const v=VIEWS.find(x=>x.toLowerCase()===String(name||'').toLowerCase());
  if(!v){ speak('这个功能区我还打不开，换个试试？'); return; }
  try{
    window.dispatchEvent(new CustomEvent('nova-assistant-open',{detail:{view:v}}));
    speak('好嘞，给你打开' + viewLabel(v) + '～');
  }catch{ speak('打开失败了，我也不知道为啥（尴尬）'); }
}

function runAction(action){
  if(!action) return;
  if(action.type==='open') openView(action.value);
  else if(action.type==='draw') showDraw(action.value);
}

// ===== AI 问答（主对话 @ 调用 / 内部调用）=====
async function ask(text){
  const q=String(text||'').trim();
  if(!q||busy) return;
  busy=true;
  // 本地意图：喊跳网红舞直接跳，不等 LLM（LLM 不知道新舞蹈键名）
  if(/团扇|琵琶|非遗|闪身步|浪子踢球|狗熊|哆嗦毛|摇头晃脑|国风|古典舞/.test(q)){
    busy=false; setMood('happy'); stopAct();
    const n=/团扇|琵琶/.test(q) ? 'pipa' : /闪身/.test(q) ? 'shanshen' : /踢球/.test(q) ? 'langzi'
          : /狗熊|哆嗦/.test(q) ? 'gouxiong' : /摇头|晃脑/.test(q) ? 'yaotou'
          : ['pipa','shanshen','langzi','gouxiong','yaotou'][Math.floor(Math.random()*5)];
    playAct(n, 8000);
    if(window.__naFx) window.__naFx.play('petal');
    speak('好嘞，给你来一段' + ({pipa:'团扇舞',shanshen:'闪身步',langzi:'浪子踢球',
          gouxiong:'狗熊哆嗦毛',yaotou:'摇头晃脑'})[n] + '～');
    return;
  }
  if(/跳.*舞|网红舞|茉茉|茉莉|烂奇迹|来一段|跳一个/.test(q)){
    const n=/烂奇迹/.test(q) ? 'lanqiji' : 'molu';
    busy=false;                       // playAct 内含 canIdle()，busy 为 true 会被拦掉
    setMood('happy');
    stopAct(); playAct(n, 8000);
    if(window.__naFx) window.__naFx.play('note');
    speak(n==='molu' ? '好嘞，茉茉手势舞，看好了～' : '烂奇迹手势舞，走一个！');
    return;
  }
  history.push({role:'user',content:q});
  if(history.length>8) history=history.slice(-8);
  setMood('think');
  speak('嗯，让我想想…');
  try{
    const r=await fetch('/api/assistant/chat',{
      method:'POST',
      headers:{'Content-Type':'application/json','x-nova-token':token()},
      body:JSON.stringify({messages:history}),
    });
    const j=await r.json();
    if(!r.ok || j.error) throw new Error(j.error||('HTTP '+r.status));
    const reply=String(j.reply||'（没听懂，再说一次？）');
    history.push({role:'assistant',content:reply+(j.action?(' [[ACTION:'+j.action.type+']]'):'')});
    speak(reply, ()=>{ if(j.action) runAction(j.action); else setMood('happy'); });
  }catch(err){
    setMood('error');
    speak('哎呀，脑子短路了：'+String(err.message||err).slice(0,24));
  }finally{ busy=false; }
}

/* ===== 跑进对话里，俯身在「真图」上使劲画 =====
   陪画的不是小站姿分身，而是一张「俯身弯腰、屁股翘起、面向画板握笔」的姿态图；
   她的笔尖锚定在 LiveSvgPaint 正在画的那个点上，身体以笔尖为支点做用力作画的律动。
   图归 Nova 主模型逐笔绘，她只负责「像真人在画板上使劲画」。 */
const PAINT_IMG = '/assets/assistant/paint-loop.webp';
// 动态立绘 104x150（带透明通道的动态 WebP，手臂在真的伸/收）；笔尖相对位置是逐帧量出来的中位点
const POSE_W = 104, POSE_H = 150;
const TIP_RX = 0.231, TIP_RY = 0.300;
const TIP_OX = POSE_W * TIP_RX, TIP_OY = POSE_H * TIP_RY;

function clearGhost(){
  if(chatGhostTimer){ clearTimeout(chatGhostTimer); chatGhostTimer=null; }
  if(pushTimer){ clearTimeout(pushTimer); pushTimer=null; }
  lastTip=null;
  if(inkLayer){ try{ inkLayer.textContent=''; }catch{} }
  if(chatGhost){
    chatGhost.classList.remove('in');
    const g=chatGhost; chatGhost=null;
    setTimeout(()=>{ try{g.remove()}catch{} }, 260);
  }
  if(root) root.classList.remove('na-away');
}

/* 落墨：每动一下就在笔尖喷两颗墨点，画完随层清掉（数量有上限，防 DOM 堆积） */
function spawnInk(x,y,n){
  if(!chatGhost || assistantHidden()) return;
  if(!inkLayer || !inkLayer.isConnected){
    inkLayer=document.createElement('div');
    inkLayer.className='na-ink';
    document.body.appendChild(inkLayer);
  }
  if(inkLayer.childElementCount>16) return;
  for(let k=0;k<n;k++){
    const d=document.createElement('i');
    const a=Math.random()*Math.PI*2, r=14+Math.random()*16;
    d.className='na-ink-dot';
    d.style.left=x+'px';
    d.style.top=y+'px';
    d.style.setProperty('--dx', Math.round(Math.cos(a)*r)+'px');
    d.style.setProperty('--dy', Math.round(Math.sin(a)*r)+'px');
    d.style.setProperty('--s', (0.55+Math.random()*0.8).toFixed(2));
    inkLayer.appendChild(d);
    setTimeout(()=>{ try{d.remove()}catch{} }, 780);
  }
}

/* 这一笔使上劲：身体压一下、笔尖闪一下、喷墨 */
function pushOnce(x,y){
  const g=chatGhost; if(!g) return;
  const body=g.querySelector('.na-body');
  if(body){
    body.classList.remove('push');
    void body.offsetWidth;          // 强制重排，让动画能重新跑
    body.classList.add('push');
  }
  const glow=g.querySelector('.na-tipglow');
  if(glow){ glow.classList.remove('flash'); void glow.offsetWidth; glow.classList.add('flash'); }
  spawnInk(x,y,3);
  if(pushTimer) clearTimeout(pushTimer);
  pushTimer=setTimeout(()=>{ if(chatGhost===g) body&&body.classList.remove('push'); }, 220);
}

// 真图每落一笔就广播笔尖屏幕坐标；把她的笔尖(刚量到的相对点)移到那里
function movePenTo(x,y){
  if(!chatGhost || typeof x!=='number' || typeof y!=='number') return;
  chatGhost.style.left=(x-TIP_OX)+'px';
  chatGhost.style.top=(y-TIP_OY)+'px';
}
function onDrawTip(ev){
  const d=(ev&&ev.detail)||{};
  if(!d || typeof d.x!=='number' || typeof d.y!=='number') return;
  // 位移超过阈值才算"这一笔真的在走"，避免原地抖动也触发发力
  const moved=!lastTip || Math.hypot(d.x-lastTip.x, d.y-lastTip.y) > 1.4;
  lastTip={x:d.x, y:d.y};
  movePenTo(d.x, d.y);
  if(moved) pushOnce(d.x, d.y);
}

function drawEnter(ev){
  const detail=(ev&&ev.detail)||{};
  const msg=detail.msg, box=detail.box;
  if(!msg || !msg.isConnected || !root || assistantHidden()) return;
  clearGhost();

  // 本体所在位置 = 起飞点（先让她从右下角"跑"过去，有连续感）
  const from=root.getBoundingClientRect();
  const fx=from.left+from.width/2, fy=from.top+from.height/2;

  const ghost=document.createElement('div');
  ghost.className='na-painter';
  ghost.innerHTML=`<span class="na-shadow"></span>`
    + `<div class="na-body"><img src="${PAINT_IMG}" alt="" draggable="false" /></div>`
    + `<span class="na-tipglow" style="left:${TIP_OX.toFixed(1)}px;top:${TIP_OY.toFixed(1)}px"></span>`
    + `<div class="na-ghost-bub"></div>`;
  document.body.appendChild(ghost);
  chatGhost=ghost;
  const bub=ghost.querySelector('.na-ghost-bub');

  // 初始落点：真图 box 的左上，等第一个 tip 事件再精确定位到笔画上
  let initX=fx, initY=fy;
  try{
    if(box && box.getBoundingClientRect){
      const br=box.getBoundingClientRect();
      initX=br.left + br.width*0.35;
      initY=br.top  + br.height*0.55;
    }
  }catch{}
  ghost.style.left=(initX-TIP_OX)+'px';
  ghost.style.top =(initY-TIP_OY)+'px';

  // 起飞：从右下角缩小态滑到画面上，再落定开始画
  const to=ghost.getBoundingClientRect();
  const tx=to.left+to.width/2, ty=to.top+to.height/2;
  ghost.style.transform=`translate(${Math.round(fx-tx)}px,${Math.round(fy-ty)}px) scale(.3)`;
  ghost.style.opacity='0';
  root.classList.add('na-away');
  setMood('think');
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
    ghost.classList.add('in');
    ghost.style.transform='';
    ghost.style.opacity='';
  }));

  // 逐字吐「我来画～」，随后进入使劲作画的律动
  let i=0; const line='我来画～';
  const type=()=>{
    if(chatGhost!==ghost) return;
    if(i<line.length){ bub.textContent+=line[i++]; chatGhostTimer=setTimeout(type,90); }
    else chatGhostTimer=setTimeout(()=>{ if(chatGhost===ghost) bub.classList.remove('show'); },2600);
  };
  bub.classList.add('show');
  chatGhostTimer=setTimeout(type,480);
}

function drawLeave(){
  if(!chatGhost) return;
  const g=chatGhost, bub=g.querySelector('.na-ghost-bub');
  if(chatGhostTimer){ clearTimeout(chatGhostTimer); chatGhostTimer=null; }
  if(bub){ bub.textContent='画好啦～'; bub.classList.add('show'); }
  g.classList.add('done');   // 收势：停止使劲律动
  if(inkLayer){ try{ inkLayer.textContent=''; }catch{} }
  setMood('happy');
  chatGhostTimer=setTimeout(()=>{ if(chatGhost===g) clearGhost(); },1300);
}

/* ===== L0 联动：主对话在干什么，她就怎么演 =====
 * 事件来自 ws.js 的进度总线（nova-assistant-run-start / -thinking / -tool-call / -run-done / -run-error）。
 * 三档反应，越往后越克制：
 *   起跑   → 手里的活放下（停待机小动作）、眼神定住（think）、头顶挂忙态
 *   长跑   → 45s / 2min 各给一句，工具堆到 4 个以上补一句「动手了」
 *   收尾   → 成功 happy、失败 error；够长的活才开口，短任务只给表情
 * 说话有节流：同一轮两次开口至少隔 8 秒，失败只报一次——她的存在感在于「对得上」，
 * 不在于「一直在响」。轮询 tick 降级成兜底对账：重连补发漏了事件也能把状态拉回来。
 */
let runFailAt=0, runSpoke=0, runWorkSaid=false, runFailSaid=false, rehearsing=false;
function runSay(kind, sayKey){
  if(busy || chatGhost) return false;
  if(runSpoke && Date.now()-runSpoke < 8000) return false;
  const p=(PERSONAS[persona]&&PERSONAS[persona].say)||{};
  const own=p[sayKey||kind];
  const pool=(Array.isArray(own)&&own.length) ? own : (LINES[kind]||[]);
  if(!pool.length) return false;
  speak(pick(pool));
  runSpoke=Date.now();
  return true;
}
function runWatchClear(){ runWatch.forEach(t=>clearTimeout(t)); runWatch=[]; }
function onRunStart(){
  lastRunning=true;
  if(runOn) return;                  // 已经在陪跑了（重复事件/重连对账），别重置计时
  runOn=true; runT0=Date.now(); runTools=0; runSpoke=0; runFailAt=0;
  runWorkSaid=false; runFailSaid=false;
  clearAct();                        // 手里的活放下：伸懒腰、打瞌睡立刻收
  if(actNextTimer){ clearTimeout(actNextTimer); actNextTimer=null; }  // 排着的下一个动作也取消
  if(!chatGhost) setMood('think');
  if(root) root.classList.add('na-busy');
  runWatchClear();
  runWatch.push(setTimeout(()=>{ if(runOn) runSay('runLong'); }, 45000));
  runWatch.push(setTimeout(()=>{ if(runOn) runSay('runLong'); }, 120000));
  // 兜底解冻：万一 done/error 都没收到（连接断了、服务重启），别让她永远冻着。
  // 15 分钟还认为自己在陪跑，一定是状态错了——宁可松手也不留个雕像。
  runWatch.push(setTimeout(()=>{
    if(!runOn) return;
    runOn=false; runWatchClear();
    if(root){ root.classList.remove('na-busy'); setMood('idle'); }
    scheduleAct();
  }, 900000));
}
function onRunEnd(rc){
  const ms=Date.now()-runT0;
  const wasOn=runOn;
  runOn=false; runWatchClear();
  if(root) root.classList.remove('na-busy');
  if(!wasOn) return;                 // 没接过起跑（重连过）就别说「跑完了」
  const failed = Number(rc)>0 || (runFailAt && Date.now()-runFailAt < 60000);
  if(failed){
    setMood('error');
    if(!runFailSaid && ms>4000){ runFailSaid=true; runSay('runFail','fail'); }
  }else{
    setMood('happy');
    if(ms>8000) runSay('runDone','done');
  }
  setTimeout(()=>{ if(canIdle()){ setMood('idle'); scheduleAct(); } }, 1700);
}
function onRunError(){
  if(!runOn) return;
  runFailAt=Date.now();
  setMood('error');
  // L0：报错 = 捂脸。别拿 ready 当门槛——预加载队列要 16 秒才轮到它，
  // 用户恰恰是刚开页面就发消息；playBusyAct 内部 ensureAct 会即时加载并等 onload。
  playBusyAct('facepalm', 3000);
  // 刚起跑就报错的，多半是参数/网络问题，一句话都别多；跑了一会儿才炸的才值得点名
  if(!runFailSaid && Date.now()-runT0 > 3000){ runFailSaid=true; runSay('runFail','fail'); }
}
function onToolCall(d){
  if(!runOn) return;
  if(d && d.error){ runFailAt=Date.now(); setMood('error'); return; }
  runTools++;
  // L0：工具调用 = 她在替你动手，播敲键盘陪跑。同上：不靠 ready 门槛，
  // playBusyAct 自己 ensureAct 即时加载，素材没到就保持站姿，不会报错。
  playBusyAct('type', 4000);
  // 工具连着上来说明真在改东西，这句只给一次，且要跑够 10 秒、至少 3 次调用才说
  if(!runWorkSaid && runTools>=3 && Date.now()-runT0>10000){
    runWorkSaid = runSay('runWork');
  }
}
function tick(){
  try{
    if(rehearsing) return;           // 复演模式下别拿真实 state.running 去「纠正」假动作
    const running=!!(state&&state.running);
    if(running!==lastRunning){
      lastRunning=running;
      if(running){ if(!runOn) onRunStart(); }
      else if(runOn) onRunEnd(0);
    }
  }catch{}
}

export function initAssistant(){
  build();
  setChatter(chatter);
  applyPersona();
  // 记光标位置：抢鼠标时假光标要从真光标那儿起手
  window.addEventListener('pointermove', e=>{ cursorAt.x=e.clientX; cursorAt.y=e.clientY; }, {passive:true});
  setInterval(tick,900);
  setInterval(chatterTick,5000);
  // Nova 主对话画图时，小人跑进消息里陪着画，画完归位
  window.addEventListener('nova-assistant-draw-start', drawEnter);
  window.addEventListener('nova-assistant-draw-tip', onDrawTip);
  window.addEventListener('nova-assistant-draw-end', drawLeave);
  // 主对话在跑：起跑 / 工具 / 收尾各自演，事件是 ws.js 抛的（L0 总线）
  window.addEventListener('nova-assistant-run-start', onRunStart);
  window.addEventListener('nova-assistant-tool-call', e=>onToolCall(e.detail));
  window.addEventListener('nova-assistant-run-error', onRunError);
  window.addEventListener('nova-assistant-run-done', e=>onRunEnd(e.detail&&e.detail.rc));
  // 思考中：只在没说话时把眼神拉回「在想」，不做别的动作，免得跟正文抢
  window.addEventListener('nova-assistant-thinking', ()=>{
    if(runOn && !busy && !chatGhost && bubbleEl && !bubbleEl.classList.contains('show')) setMood('think');
  });
  // 视线跟随 + 待机动作
  window.addEventListener('pointermove', trackPointer, {passive:true});
  scheduleAct();
  /* 一进页面：只说话，不播动作。
     原来这里会 playAct('wave') —— wave 素材 514KB，等于首屏硬拉半个 MB。
     挥手留给「鼠标真的靠近」时触发（pointerenter 已有节流逻辑），
     那时素材多半已被预热好了，体验反而更自然。 */
  // ?narun=... 是联动复演：开场两句问候会盖掉要验的那句台词，所以复演时闭嘴
  const _q=new URLSearchParams(location.search);
  const _rehearse=!!_q.get('narun');
  setTimeout(()=>{ if(!_rehearse && canIdle()) speak(pick(EXTRA.greet)); }, 2200);
  // 调试：?naact=stretch|doze|wave|fist 直接锁定该动作；?nado=smash|steal 直接使个坏
  try{
    const q=new URLSearchParams(location.search);
    const fa=q.get('naact');
    if(fa && VID_ACT[fa]) setTimeout(()=>playAct(fa, 600000), 300);
    const fd=q.get('nado');
    if(fd==='smash'){ document.body.classList.add('na-slow'); setTimeout(()=>doSmash(), 1200); }
    if(fd==='steal') setTimeout(()=>doSteal(), 1200);
    if(fd==='menu') setTimeout(()=>openMenu(), 600);
    const fp=q.get('napl');
    if(fp) setTimeout(()=>{ if(window.__naGames) window.__naGames.play(fp); }, 900);
    /* 联动复演：?narun=start|done|fail|tools
       走的是和 ws 事件同一套处理函数，用来验收「起跑冻结 / 收尾反应 / 工具进度」，不必真发消息。
       done/fail 会把本轮起始时间往前推 12 秒，否则「跑得够久才开口」那条规则永远不触发。 */
    const fr=q.get('narun');
    if(fr){
      rehearsing=true;
      setTimeout(()=>{
        onRunStart();
        if(fr==='start') return;
        runT0=Date.now()-12000;
        if(fr==='tools'){
          setTimeout(()=>{ for(let i=0;i<4;i++) onToolCall({tool:'demo'+i,status:'done'}); }, 300);
        }else{
          setTimeout(()=>{ if(fr==='fail'){ onRunError(); onRunEnd(1); } else onRunEnd(0); }, 600);
        }
      }, 1200);
    }
  }catch{}
  // 切走再回来：离开够久就打个招呼
  document.addEventListener('visibilitychange', ()=>{
    if(document.hidden){ hiddenAt=Date.now(); return; }
    const away=(Date.now()-(hiddenAt||0))/1000;
    hiddenAt=0; markInteract(); awaySaid={};
    if(away>180) setTimeout(()=>{ if(!busy && !chatGhost) speak(pick(LINES.back)); }, 900);
    scheduleAct();
  });
  // 人格单一来源：她说什么不再硬编码在文件里，而是和主对话共用 persona-core.json
  // ——改语气等于改人格，两边一起变；拉不到就继续用内置台词，不拦界面。
  fetch('/assets/persona-core.json').then(r=>r.json()).then(core=>{
    const v=(core&&core.voice)||{};
    const applied={act:[],idle:[],poke:[],extra:[],persona:[],skipped:[]};
    const ok=a=>Array.isArray(a)&&a.length>0;
    // 动作台词：VID_ACT[k].lines
    Object.keys(v.act||{}).forEach(k=>{
      if(!VID_ACT[k]) return applied.skipped.push('act.'+k);
      if(!ok(v.act[k])) return;
      VID_ACT[k].lines=v.act[k]; applied.act.push(k);
    });
    // 空闲/离开/回来：LINES[k]
    Object.keys(v.idle||{}).forEach(k=>{
      if(!LINES[k]) return applied.skipped.push('idle.'+k);
      if(!ok(v.idle[k])) return;
      LINES[k]=v.idle[k]; applied.idle.push(k);
    });
    // 被戳：POKES[].t
    Object.keys(v.poke||{}).forEach(k=>{
      const p=POKES.find(x=>x.m===k);
      if(!p) return applied.skipped.push('poke.'+k);
      if(!ok(v.poke[k])) return;
      p.t=v.poke[k]; applied.poke.push(k);
    });
    // 开场问候 / 连点彩蛋
    const ex=v.extra||{};
    Object.keys(ex).forEach(k=>{
      if(!EXTRA[k]) return applied.skipped.push('extra.'+k);
      if(ok(ex[k])){ EXTRA[k]=ex[k]; applied.extra.push(k); }
    });
    // 性格档位台词：PERSONAS[档位].say[动作]
    const pv=v.persona||{};
    Object.keys(pv).forEach(pk=>{
      const t=PERSONAS[pk];
      if(!t||!t.say) return applied.skipped.push('persona.'+pk);
      Object.keys(pv[pk]).forEach(kind=>{
        if(!Array.isArray(t.say[kind])) return applied.skipped.push('persona.'+pk+'.'+kind);
        if(!ok(pv[pk][kind])) return;
        t.say[kind]=pv[pk][kind]; applied.persona.push(pk+'.'+kind);
      });
    });
    // 验收钩子：控制台一眼看出哪些真生效、哪些键名写错被丢
    window.__novaVoiceApplied=applied;
    if(applied.skipped.length) console.warn('[nova] 人格台词键名对不上，已忽略:',applied.skipped);
  }).catch(e=>console.warn('[nova] 人格台词加载失败，沿用内置台词:',e));
  window.novaAssistant={
    ask, speak, available:true, name:'Nova 助手',
    menu:openMenu,
    act:()=>{ const a=wPick(actsOf()); playAct(a.n,a.d); },
    actByName:(n,d)=>{ if(!VID_ACT[n]) return false; playAct(n, d||2200); return true; },
    dance:(n,d)=>{ const ok=['molu','lanqiji','kemusan','pipa','shanshen','langzi','gouxiong','yaotou'].filter(k=>VID_ACT[k]);
                   const name=ok.indexOf(n)>=0?n:(ok[0]||''); if(!name) return false;
                   stopAct(); playAct(name,d||8000);
                   if(window.__naFx) window.__naFx.play(['pipa','shanshen','langzi','gouxiong','yaotou'].indexOf(name)>=0?'petal':'note'); return true; },
    chatter:setChatter,
    // 验收钩子：控制台 novaAssistant.run() / .runDone(1) 直接演一遍联动，不用真发消息
    run:onRunStart, runDone:onRunEnd,
    rig:()=>window.__naRig,   // 验收钩子：控制台 novaAssistant.rig().act('nod')
    fx:()=>window.__naFx,     // 特效钩子：novaAssistant.fx().play('heart')
    fxList:()=>window.__naFx ? window.__naFx.list : [],
    games:()=>window.__naGames, // 玩法钩子：novaAssistant.games().play('dice')
  };
  setTimeout(()=>{
    if(_rehearse) return;
    if(!bubbleEl.classList.contains('show')){
      const h=new Date().getHours();
      const hi = (h>=0&&h<5) ? '这么晚还没睡？' : (h<11 ? '早啊～' : (h<14 ? '中午好～' : (h<19 ? '下午好～' : '晚上好～')));
      speak(hi + '我在右下角：点我互动、拖我换位置、双击或右键能调设置，Nova 画图时我会跑进去陪着画。');
    }
  },1500);
}
