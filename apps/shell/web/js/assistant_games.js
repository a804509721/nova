/* ============================================================================
 * Nova 助手 · 程序化玩法包 (assistant_games.js)
 * ----------------------------------------------------------------------------
 * 不依赖任何视频素材：猜拳 / 掷骰子 / 抛硬币 / 跳舞 / 唱歌 / 比心 /
 * 打哈欠 / 甩头 / 生气 / 撒娇 / 敬礼 / 思考。
 * 用 DOM 道具浮层 + 形变脉冲 + 粒子实现。自带 CSS 注入，失败不影响主助手。
 *
 * 用法（主文件 build 里）：
 *   import('./assistant_games.js').then(m=>{
 *     window.__naGames = m.createGames({ speak, setMood, getRoot:()=>root });
 *   });
 *   之后 window.__naGames.play('dice') 等。
 * ========================================================================== */

const CSS = `
.na-prop{position:fixed;z-index:960;pointer-events:none;transform:translate(-50%,-50%);will-change:transform,opacity}
.na-prop.in{animation:np-in .28s cubic-bezier(.2,1.3,.4,1) both}
.na-prop-card{background:linear-gradient(160deg,rgba(13,27,42,.96),rgba(9,20,34,.96));border:1px solid rgba(92,224,255,.5);
  border-radius:16px;padding:14px 20px;box-shadow:0 8px 34px rgba(0,0,0,.5),0 0 22px rgba(92,224,255,.16);
  color:#dceaf7;font-size:15px;font-weight:600;letter-spacing:.5px;text-align:center;min-width:96px}
.na-prop-card .big{display:block;font-size:34px;line-height:1.15;margin:2px 0 4px;color:#7ce6ff;text-shadow:0 0 16px rgba(92,224,255,.6)}
.na-prop-card .sub{display:block;font-size:12px;font-weight:400;color:#8fb3cf;margin-top:3px}
@keyframes np-in{from{opacity:0;transform:translate(-50%,-50%) scale(.6) rotate(-8deg)}to{opacity:1;transform:translate(-50%,-50%) scale(1) rotate(0)}}
.na-dice-face{width:66px;height:66px;border-radius:14px;background:#f4f9ff;position:relative;box-shadow:inset 0 -4px 0 rgba(0,0,0,.12),0 0 20px rgba(92,224,255,.3)}
.na-dice-face i{position:absolute;width:12px;height:12px;border-radius:50%;background:#1b3a5c;transform:translate(-50%,-50%)}
.na-dice-face.roll{animation:np-roll .9s cubic-bezier(.3,.7,.4,1)}
@keyframes np-roll{0%{transform:rotate(0) scale(.7)}60%{transform:rotate(540deg) scale(1.12)}100%{transform:rotate(720deg) scale(1)}}
.na-coin{width:58px;height:58px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#fff3b0,#ffc93c 55%,#c8901a);
  border:3px solid #ffe9a0;display:grid;place-items:center;color:#8a5b00;font-size:26px;font-weight:800;box-shadow:0 0 22px rgba(255,201,60,.5)}
.na-coin.flip{animation:np-flip 1s cubic-bezier(.3,.7,.4,1)}
@keyframes np-flip{0%{transform:rotateY(0) translateY(0) scale(.8)}45%{transform:rotateY(900deg) translateY(-70px) scale(1.1)}100%{transform:rotateY(1800deg) translateY(0) scale(1)}}
.na-rps-hand{font-size:52px;line-height:1;filter:drop-shadow(0 4px 10px rgba(0,0,0,.4))}
.na-rps-hand.shake{animation:np-shake .55s ease}
@keyframes np-shake{0%,100%{transform:rotate(0)}25%{transform:rotate(-18deg)}50%{transform:rotate(16deg)}75%{transform:rotate(-12deg)}}
.na-zzz{position:fixed;z-index:959;pointer-events:none;color:#9fd8ff;font-weight:800;font-size:20px;text-shadow:0 0 12px rgba(120,200,255,.7)}
.na-zzz span{position:absolute;animation:np-z 1.8s ease-out both}
@keyframes np-z{0%{opacity:0;transform:translate(0,0) scale(.6)}25%{opacity:1}100%{opacity:0;transform:translate(34px,-78px) scale(1.3)}}
.na-root.na-dance .na-avatar{animation:np-dance 1.6s ease-in-out 2}
@keyframes np-dance{0%,100%{transform:translateX(0) rotate(0)}25%{transform:translateX(-7px) rotate(-6deg)}50%{transform:translateY(-9px) rotate(0)}75%{transform:translateX(7px) rotate(6deg)}}
.na-root.na-yawn .na-avatar{animation:np-yawn 2.2s ease-in-out}
@keyframes np-yawn{0%,100%{transform:scaleY(1)}40%,60%{transform:scaleY(1.06) rotate(3deg)}}
.na-root.na-excited .na-avatar{animation:np-excited .5s ease-in-out 4}
@keyframes np-excited{0%,100%{transform:translateY(0)}50%{transform:translateY(-14px)}}
.na-root.na-salute .na-avatar{animation:np-salute 1s ease-in-out}
@keyframes np-salute{0%,100%{transform:rotate(0)}45%{transform:rotate(-5deg) translateY(-4px)}}
`;

function injectCss(){
  if(document.getElementById('naGamesCss')) return;
  const s=document.createElement('style');
  s.id='naGamesCss';
  s.textContent=CSS;
  document.head.appendChild(s);
}
const pick=a=>a[Math.floor(Math.random()*a.length)];
const rnd=(a,b)=>a+Math.random()*(b-a);

export function createGames(opt){
  const { speak=()=>{}, setMood=()=>{}, getRoot=()=>null } = opt||{};
  injectCss();

  let prop=null, propTimer=null, zzzTimer=null;
  function clearProp(){
    if(propTimer){ clearTimeout(propTimer); propTimer=null; }
    if(prop){ try{prop.remove()}catch{} prop=null; }
  }
  function anchor(){
    const r=getRoot();
    const el=r||document.getElementById('novaAssistant');
    const b=el ? el.getBoundingClientRect() : {left:innerWidth-180,top:innerHeight-260,width:150,height:200};
    /* 气泡是 absolute 钉在人物头顶（bottom:100%+8px），root.top 正是它占的那块。
       道具卡原来以 root.top 为中心，translate(-50%,-50%) 后下半张正好压住气泡，
       实测把「手气不错，4点～」挡掉半句。改为以气泡顶为基准，整体放到气泡上方。 */
    const bub=el && el.querySelector('.na-bubble');
    const bb=bub && bub.getBoundingClientRect();
    return { x:b.left+b.width/2, y:(bb && bb.top ? bb.top : b.top)-6 };
  }
  function showCard(inner, dur=2000){
    clearProp();
    const a=anchor();
    prop=document.createElement('div');
    prop.className='na-prop in';
    prop.innerHTML='<div class="na-prop-card">'+inner+'</div>';
    // transform 是 translate(-50%,-50%)，top 指卡片中心；先量高再上移半个身位
    document.body.appendChild(prop);
    const h=prop.offsetHeight||96;
    prop.style.left=a.x+'px';
    prop.style.top=Math.max(12, a.y - h/2 - 8)+'px';
    propTimer=setTimeout(()=>{ clearProp(); }, dur);
  }
  function fx(name){
    try{ const f=window.__naFx; if(f&&typeof f.play==='function') f.play(name); }catch{}
  }
  function rig(name, v=1, ms=600){
    try{ const r=window.__naRig; if(r&&typeof r.pulse==='function') r.pulse(name,v,ms); }catch{}
  }
  function rootAct(cls, ms){
    const r=getRoot();
    if(!r) return;
    r.classList.remove(cls); void r.offsetWidth; r.classList.add(cls);
    setTimeout(()=>{ try{r.classList.remove(cls)}catch{} }, ms);
  }

  const GAMES={
    /* 猜拳：她随机出手，也判输赢 */
    rps(){
      const me=pick(['✊','✌️','🖐️']);
      const names={'✊':'石头','✌️':'剪刀','🖐️':'布'};
      const you=pick(['✊','✌️','🖐️']);
      rig('bounce',1,500); setMood('wink');
      showCard('<span class="na-rps-hand shake">'+me+'</span><span class="sub">我出'+names[me]+'！</span>', 1800);
      speak(pick(['我出'+names[me]+'，你呢？','石头剪刀布～我出了'+names[me]+'！','（出手）'+names[me]+'！']));
      fx('star');
    },
    /* 掷骰子：真随机 1-6，九宫格点阵 */
    dice(){
      const n=1+Math.floor(Math.random()*6);
      const P={
        1:[4],2:[0,8],3:[0,4,8],4:[0,2,6,8],5:[0,2,4,6,8],6:[0,2,3,5,6,8]
      }[n];
      let dots='';
      for(let i=0;i<9;i++){
        const x=[20,50,80][i%3], y=[20,50,80][Math.floor(i/3)];
        if(P.indexOf(i)>=0) dots+='<i style="left:'+x+'px;top:'+y+'px"></i>';
      }
      rig('bounce',1.2,700); setMood('surprise');
      showCard('<div class="na-dice-face roll">'+dots+'</div><span class="sub">掷出 '+n+' 点！</span>', 2200);
      speak(pick(['骰子骰子，给我个'+n+'！','哇，是'+n+'点！','手气不错，'+n+'点～']));
      fx(n===6?'firework':'star');
    },
    /* 抛硬币：正反面 + 立起来小概率 */
    coin(){
      const head=Math.random()<0.5;
      rig('bounce',1,700); setMood('wink');
      showCard('<div class="na-coin flip">'+(head?'正':'反')+'</div><span class="sub">'+(head?'正面朝上！':'反面朝上！')+'</span>', 2200);
      speak(pick(['抛硬币？我赌'+(head?'正面':'反面')+'！','是'+(head?'正':'反')+'面，认了吧～','再来一次？我手气很旺的。']));
      fx('money');
    },
    /* 跳舞：身体律动 + 音符粒子 */
    dance(){
      setMood('happy'); rootAct('na-dance',3400);
      rig('sway',1.2,3200); rig('bounce',0.7,3200);
      fx('note'); fx('star');
      speak(pick(['♪ 跟我一起摇摆～','跳舞时间到！','看我这段，是不是很灵活？']));
    },
    /* 唱歌：音符 + 点头打节拍 */
    sing(){
      setMood('happy');
      rig('nod',0.8,2600); rig('sway',0.5,2600);
      fx('note');
      speak(pick(['♪♪ 啦～啦～啦～','我给你唱首歌吧：小鸡小鸡咯咯咯～','今天心情好，唱歌给你听！']));
    },
    /* 比心：爱心粒子 + 歪头卖萌 */
    heart(){
      setMood('shy'); rig('tilt',0.8,1400);
      fx('heart');
      speak(pick(['（比心）啵～','这个送给你，不许拒绝！','❤ 你今天是不是特别好看？']));
      setTimeout(()=>fx('heart'), 500);
    },
    /* 打哈欠：身体拉伸 + Zzz 飘字 */
    yawn(){
      setMood('idle'); rootAct('na-yawn',2300);
      rig('nod',0.6,1800); rig('breathe',1,1800);
      const a=anchor();
      for(let i=0;i<3;i++){
        const z=document.createElement('div');
        z.className='na-zzz';
        z.style.left=(a.x+20)+'px'; z.style.top=(a.y-10)+'px';
        z.innerHTML='<span style="animation-delay:'+(i*0.45)+'s;font-size:'+(16+i*6)+'px">z</span>';
        document.body.appendChild(z);
        zzzTimer=setTimeout(()=>{ try{z.remove()}catch{} }, 2100+i*450);
      }
      fx('bubble');
      speak(pick(['哈——欠…','（揉眼睛）有点困了…','昨晚没睡好，别学我。']));
    },
    /* 甩头：快速摇头 + 碎发粒子 */
    shake(){
      setMood('error'); rig('nod',1.6,1400); rig('hair',1.4,1400);
      fx('anger');
      speak(pick(['（甩头）不听不听！','不要！我拒绝！','摇头摇头，这事跟我没关系。']));
    },
    /* 生气：十字怒气 + 跺脚 */
    angry(){
      setMood('error'); rootAct('na-excited',2200);
      rig('bounce',1.3,1600); fx('anger');
      speak(pick(['哼！我生气了！','再逗我我就锤你！','（鼓腮帮子）气气气！']));
    },
    /* 撒娇：歪头 + 花瓣 */
    coquette(){
      setMood('shy'); rig('tilt',1.2,1600); rig('sway',0.6,1600);
      fx('petal'); fx('heart');
      speak(pick(['哎呀，别这样嘛～','（蹭蹭）好不好嘛～','你就答应我呗～']));
    },
    /* 敬礼：点头 + 闪光 */
    salute(){
      setMood('happy'); rootAct('na-salute',1200); rig('nod',1,900);
      fx('sparkle');
      speak(pick(['收到！保证完成任务～','（敬礼）交给我吧！','是！长官！']));
    },
    /* 思考：摸下巴 + 问号 */
    think(){
      setMood('think'); rig('tilt',0.7,1600); rig('nod',0.4,1600);
      showCard('<span class="big">？</span><span class="sub">让我想想…</span>', 1600);
      fx('bubble');
      speak(pick(['嗯…这个问题嘛…','让本天才想一想。','（托腮）有道理，很有道理。']));
    },
    /* 庆祝：撒花 + 蹦跳 */
    cheer(){
      setMood('happy'); rootAct('na-excited',2400);
      rig('bounce',1.4,2400); fx('confetti'); fx('firework');
      speak(pick(['耶——！成功了！','太棒啦，撒花撒花！','（转圈）开心开心！']));
    },
  };

  function play(name, dur){
    const g=GAMES[name];
    if(!g) return false;
    clearProp();   // 切换玩法先清掉上一个的道具浮层，避免残留
    try{ g(dur); }catch(e){ console.info('[nova] 玩法 '+name+' 出错:',e&&e.message); return false; }
    return true;
  }

  return {
    play,
    list:Object.keys(GAMES),
    stop(){ clearProp(); if(zzzTimer){clearTimeout(zzzTimer);zzzTimer=null;} },
  };
}
