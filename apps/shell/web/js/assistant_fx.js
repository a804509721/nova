/* ============================================================================
 * Nova 助手 · 粒子特效扩展包 v2 (assistant_extra.js)
 * ----------------------------------------------------------------------------
 * 在原 assistant_fx.js(smash/blast/dodge) 基础上，把特效扩到 18 种，
 * 全部纯 canvas 绘制、零素材、可调色。复用同一个 #naFx 画布，
 * 由主文件 setBody 里 window.__naFx.play(name) 触发。
 *
 * play(name) 可用：
 *   smash  陨石劈砍      blast   传送穿梭      dodge   躲闪冲击波
 *   heart  爱心          star    星星眨眼      sparkle 闪光
 *   petal  花瓣          bubble  泡泡          snow    飘雪
 *   confetti 彩带庆祝    firework 烟花         note    音符
 *   anger  生气十字      sweat   汗滴          tear    泪滴
 *   money  金币          clover  四叶草        rainbow 彩虹
 * ========================================================================== */

export function createFx(canvas){
  const ctx = canvas.getContext('2d');
  if(!ctx) return null;
  let raf=0, running=false;
  let parts=[], rings=[], streaks=[], t0=0, kind='';
  const W=()=>canvas.width, H=()=>canvas.height;
  const rnd=(a,b)=>a+Math.random()*(b-a);
  const tau=Math.PI*2;
  const clear=()=>{ parts=[]; rings=[]; streaks=[]; };

  /* ---------- 粒子种子 ---------- */
  function heart(){
    for(let i=0;i<12;i++) parts.push({
      type:'heart', x:W()*0.5+rnd(-46,46), y:H()*0.5+rnd(-20,40),
      vx:rnd(-0.8,0.8), vy:rnd(-2.6,-1.1), r:rnd(5,11), life:1, decay:rnd(0.008,0.014),
      rot:rnd(-0.4,0.4), vr:rnd(-0.03,0.03),
      color:pickColor(['#ff6b9d','#ff8fb1','#ffb3c6','#ff4d7d'])
    });
  }
  function stars(name){
    for(let i=0;i<14;i++) parts.push({
      type:'star', x:W()*0.5+rnd(-60,60), y:H()*0.42+rnd(-40,60),
      vx:rnd(-0.7,0.7), vy:rnd(-1.8,0.4), r:rnd(3,8), life:1, decay:rnd(0.012,0.02),
      rot:rnd(0,tau), vr:rnd(-0.06,0.06),
      color:pickColor(name==='sparkle'?['#fff3b0','#ffe066','#5ce0ff','#ffffff']:['#ffe066','#ffd54a','#fff3b0']),
      sparkle:name==='sparkle'
    });
  }
  function falling(name){
    const conf=(name==='confetti');
    const snow=(name==='snow');
    const pet=(name==='petal');
    const n=conf?34:snow?26:18;
    for(let i=0;i<n;i++) parts.push({
      type: conf?'confetti' : snow?'snow' : 'petal',
      x:rnd(0,W()), y:snow?rnd(0,H()*0.8):rnd(-H()*0.3,0),
      vx:conf?rnd(-1.4,1.4):snow?rnd(-0.5,0.5):rnd(-1.1,-0.2),
      vy:conf?rnd(2.2,4.6):snow?rnd(1.8,3.4):rnd(1.3,2.6),
      r:conf?rnd(3,7):snow?rnd(2,5):rnd(4,8), life:1, decay:0.0028,
      rot:rnd(0,tau), vr:rnd(-0.09,0.09),
      color:pickColor(conf?['#5ce0ff','#ff6b9d','#ffe066','#8be08a','#b28cff']:
                     snow?['#ffffff','#dceaf7','#bcd8f2']:['#ff9ec4','#ffc0d9','#ffd9e6'])
    });
  }
  function bubbles(){
    for(let i=0;i<20;i++) parts.push({
      type:'bubble', x:W()*0.5+rnd(-70,70), y:H()*0.85+rnd(-30,30),
      vx:rnd(-0.5,0.5), vy:rnd(-2.8,-1.2), r:rnd(4,12), life:1, decay:rnd(0.008,0.013),
      rot:0, vr:0, color:'rgba(150,225,255,0.85)'
    });
  }
  function notes(){
    for(let i=0;i<12;i++) parts.push({
      type:'note', x:W()*0.5+rnd(-56,56), y:H()*0.6+rnd(-30,30),
      vx:rnd(-0.6,0.6), vy:rnd(-2.2,-1.0), r:rnd(7,13), life:1, decay:rnd(0.008,0.013),
      rot:rnd(-0.3,0.3), vr:rnd(-0.04,0.04),
      color:pickColor(['#5ce0ff','#8be08a','#ffe066','#ff8fb1'])
    });
  }
  function anger(){
    for(let i=0;i<7;i++) parts.push({
      type:'cross', x:W()*0.5+rnd(-50,50), y:H()*0.3+rnd(-30,30),
      vx:rnd(-0.5,0.5), vy:rnd(-2.4,-1.2), r:rnd(6,11), life:1, decay:0.014,
      rot:rnd(-0.5,0.5), vr:rnd(-0.05,0.05), color:'#ff5a5a'
    });
  }
  function drops(name){
    const sweat=(name==='sweat');
    for(let i=0;i<(sweat?4:5);i++) parts.push({
      type:'drop', x:W()*0.5+rnd(-46,46), y:H()*0.26+rnd(-16,16),
      vx:rnd(-0.35,0.35), vy:2+rnd(0,1.6), r:rnd(3,6), life:1, decay:0.011,
      rot:0, vr:0, color:sweat?'rgba(170,220,255,0.9)':'#7ec8ff'
    });
  }
  function money(){
    for(let i=0;i<16;i++) parts.push({
      type:'coin', x:W()*0.5+rnd(-54,54), y:H()*0.58+rnd(-30,40),
      vx:rnd(-1.1,1.1), vy:rnd(-3.2,-1.4), r:rnd(6,11), life:1, decay:rnd(0.008,0.013),
      rot:rnd(0,tau), vr:rnd(-0.12,0.12), color:'#ffd54a'
    });
  }
  function clover(){
    for(let i=0;i<10;i++) parts.push({
      type:'clover', x:W()*0.5+rnd(-50,50), y:H()*0.55+rnd(-20,40),
      vx:rnd(-0.7,0.7), vy:rnd(-2.2,-0.9), r:rnd(6,10), life:1, decay:rnd(0.008,0.013),
      rot:rnd(0,tau), vr:rnd(-0.05,0.05), color:'#6fd08c'
    });
  }
  function rainbow(){
    const cols=['#ff6b6b','#ffd54a','#8be08a','#5ce0ff','#8f8cff','#ff8fb1'];
    cols.forEach((c,i)=>rings.push({ x:W()*0.5, y:H()*0.62, r:22+i*9, max:180+i*10, life:1, decay:0.006, lw:3, arc:true, color:c }));
  }
  function firework(){
    const cx=W()*0.5+rnd(-50,50), cy=H()*0.42+rnd(-40,20);
    const col=pickColor(['#ff6b9d','#ffe066','#5ce0ff','#8be08a','#b28cff']);
    for(let i=0;i<34;i++){
      const a=(i/34)*tau+ rnd(-0.1,0.1), sp=rnd(2.5,7);
      parts.push({ type:'spark', x:cx, y:cy, vx:Math.cos(a)*sp, vy:Math.sin(a)*sp,
        r:rnd(1.6,3.6), life:1, decay:rnd(0.014,0.024), rot:0, vr:0, color:col });
    }
    rings.push({ x:cx, y:cy, r:6, max:90, life:1, decay:0.02, lw:3, color:'rgba(255,255,255,' });
  }
  function meteor(){
    const x=W()*(0.5+rnd(-0.06,0.06));
    parts.push({ type:'meteor', x, y:H()*0.03, vx:0, vy:5.5, r:26, life:1, trail:[] });
  }
  function burstSmash(x,y){
    for(let i=0;i<26;i++){
      const a=rnd(0,tau), sp=rnd(2,8);
      parts.push({ type:'spark', x, y, vx:Math.cos(a)*sp, vy:Math.sin(a)*sp-1,
        r:rnd(1.5,4), life:1, decay:0.022, rot:0, vr:0,
        color:pickColor(['#fff3b0','#ff9d4d','#ff5722']) });
    }
    rings.push({ x, y, r:8, max:90, life:1, decay:0.028, lw:3, color:'rgba(255,180,80,' });
  }
  function blastSeed(){
    rings.push({ x:W()*0.5, y:H()*0.42, r:10, max:180, life:1, decay:0.028, lw:3, color:'rgba(120,230,255,' });
    rings.push({ x:W()*0.5, y:H()*0.42, r:4,  max:130, life:1, decay:0.028, lw:3, color:'rgba(200,250,255,' });
    for(let i=0;i<18;i++){
      const side=Math.random()<0.5?-1:1;
      streaks.push({ x:W()*0.5+side*rnd(0,40), y:rnd(H()*0.15,H()*0.85), vx:side*rnd(6,14), vy:rnd(-1,1), len:rnd(20,60), life:1, decay:0.03 });
    }
    for(let i=0;i<16;i++) parts.push({ type:'spark', x:W()*0.5+rnd(-20,20), y:rnd(H()*0.3,H()*0.7),
      vx:rnd(-3,3), vy:rnd(-4,2), r:rnd(1.5,3.5), life:1, decay:0.022, rot:0, vr:0, color:'#bff4ff' });
  }
  function dodgeSeed(){
    rings.push({ x:W()*0.5, y:H()*0.45, r:6, max:120, life:1, decay:0.028, lw:3, color:'rgba(180,210,255,' });
    for(let i=0;i<3;i++) parts.push({ type:'drop', x:W()*(0.42+rnd(0,0.16)), y:H()*0.22,
      vx:rnd(-0.5,0.5), vy:2+rnd(0,1.5), r:rnd(3,5), life:1, decay:0.012, rot:0, vr:0, color:'rgba(170,220,255,0.85)' });
  }
  function pickColor(a){ return a[Math.floor(Math.random()*a.length)]; }

  /* ---------- 形状绘制 ---------- */
  function draw(p){
    ctx.save();
    ctx.translate(p.x,p.y);
    ctx.rotate(p.rot||0);
    ctx.globalAlpha=Math.max(0,p.life);
    ctx.fillStyle=p.color; ctx.strokeStyle=p.color;
    const r=p.r;
    switch(p.type){
      case 'heart':{
        ctx.beginPath();
        ctx.moveTo(0,r*0.28);
        ctx.bezierCurveTo(r*1.3,-r*0.5, r*0.6,-r*1.25, 0,-r*0.45);
        ctx.bezierCurveTo(-r*0.6,-r*1.25, -r*1.3,-r*0.5, 0,r*0.28);
        ctx.fill();
        break;
      }
      case 'star':{
        ctx.beginPath();
        for(let i=0;i<10;i++){
          const a=(i*Math.PI/5)-Math.PI/2, rr=i%2?r*0.44:r;
          const x=Math.cos(a)*rr, y=Math.sin(a)*rr;
          i?ctx.lineTo(x,y):ctx.moveTo(x,y);
        }
        ctx.closePath(); ctx.fill();
        if(p.sparkle && r>6){ ctx.globalAlpha*=0.5; ctx.beginPath(); ctx.moveTo(-r*1.8,0); ctx.lineTo(r*1.8,0); ctx.moveTo(0,-r*1.8); ctx.lineTo(0,r*1.8); ctx.lineWidth=1.5; ctx.stroke(); }
        break;
      }
      case 'confetti':{
        ctx.fillRect(-r*0.5,-r*0.32,r,r*0.64);
        break;
      }
      case 'snow':{
        ctx.lineWidth=1.4;
        for(let i=0;i<3;i++){ const a=i*Math.PI/3; ctx.beginPath(); ctx.moveTo(-Math.cos(a)*r,-Math.sin(a)*r); ctx.lineTo(Math.cos(a)*r,Math.sin(a)*r); ctx.stroke(); }
        break;
      }
      case 'petal':{
        ctx.beginPath(); ctx.ellipse(0,0,r*0.55,r,0,0,tau); ctx.fill();
        break;
      }
      case 'bubble':{
        ctx.lineWidth=1.6; ctx.globalAlpha*=0.8;
        ctx.beginPath(); ctx.arc(0,0,r,0,tau); ctx.stroke();
        ctx.globalAlpha*=0.5; ctx.beginPath(); ctx.arc(-r*0.32,-r*0.32,r*0.24,0,tau); ctx.fill();
        break;
      }
      case 'note':{
        ctx.beginPath(); ctx.ellipse(-r*0.2,r*0.42,r*0.42,r*0.3,-0.4,0,tau); ctx.fill();
        ctx.fillRect(r*0.15,-r*0.75,r*0.16,r*1.2);
        ctx.beginPath(); ctx.moveTo(r*0.31,-r*0.75); ctx.quadraticCurveTo(r*0.95,-r*0.55,r*0.6,-r*0.1); ctx.lineTo(r*0.6,-r*0.34); ctx.quadraticCurveTo(r*0.8,-r*0.6,r*0.31,-r*0.55); ctx.fill();
        break;
      }
      case 'cross':{
        ctx.lineWidth=Math.max(2,r*0.25);
        ctx.beginPath(); ctx.moveTo(-r,-r); ctx.lineTo(r,r); ctx.moveTo(r,-r); ctx.lineTo(-r,r); ctx.stroke();
        break;
      }
      case 'drop':{
        ctx.beginPath(); ctx.moveTo(0,-r); ctx.bezierCurveTo(r*0.85,r*0.1, r*0.6,r*1.2, 0,r*1.2); ctx.bezierCurveTo(-r*0.6,r*1.2, -r*0.85,r*0.1, 0,-r); ctx.fill();
        break;
      }
      case 'coin':{
        ctx.beginPath(); ctx.arc(0,0,r,0,tau); ctx.fill();
        ctx.globalAlpha*=0.55; ctx.fillStyle='#a86400';
        ctx.font='bold '+(r*1.1)+'px sans-serif'; ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.fillText('¥',0,0);
        break;
      }
      case 'clover':{
        for(let i=0;i<4;i++){ const a=i*Math.PI/2; ctx.beginPath(); ctx.arc(Math.cos(a)*r*0.6,Math.sin(a)*r*0.6,r*0.55,0,tau); ctx.fill(); }
        break;
      }
      case 'spark':{
        ctx.beginPath(); ctx.arc(0,0,r,0,tau); ctx.fill();
        break;
      }
      case 'meteor':{
        const g=ctx.createRadialGradient(0,0,1,0,0,r);
        g.addColorStop(0,'#fff6d0'); g.addColorStop(0.4,'#ff9a3c'); g.addColorStop(1,'rgba(180,40,10,0)');
        ctx.beginPath(); ctx.arc(0,0,r,0,tau); ctx.fillStyle=g; ctx.fill();
        break;
      }
    }
    ctx.restore();
  }

  /* ---------- 主循环 ---------- */
  function play(name){
    clear();
    kind=name; t0=performance.now();
    switch(name){
      case 'smash': meteor(); break;
      case 'blast': blastSeed(); break;
      case 'dodge': dodgeSeed(); break;
      case 'heart': heart(); break;
      case 'star': case 'sparkle': stars(name); break;
      case 'petal': case 'confetti': case 'snow': falling(name); break;
      case 'bubble': bubbles(); break;
      case 'note': notes(); break;
      case 'anger': anger(); break;
      case 'sweat': case 'tear': drops(name); break;
      case 'money': money(); break;
      case 'clover': clover(); break;
      case 'rainbow': rainbow(); break;
      case 'firework': firework(); break;
      default: return;
    }
    if(!running){ running=true; raf=requestAnimationFrame(frame); }
  }

  function frame(now){
    if(!running) return;
    const elapsed=now-t0;
    ctx.clearRect(0,0,W(),H());

    if(kind==='smash' && !window.__fxBurst && elapsed>1200){
      window.__fxBurst=1; burstSmash(W()*0.5,H()*0.5);
    }
    for(const p of parts){
      if(p.type==='meteor'){
        p.trail.push({x:p.x,y:p.y}); if(p.trail.length>14)p.trail.shift();
        p.y+=p.vy; p.x+=p.vx;
        for(let i=0;i<p.trail.length;i++){
          const t=p.trail[i], a=(i/p.trail.length)*0.55;
          ctx.beginPath(); ctx.arc(t.x,t.y,p.r*(0.3+0.7*i/p.trail.length),0,tau);
          ctx.fillStyle='rgba(255,'+(100+i*8)+',40,'+a+')'; ctx.fill();
        }
        draw(p);
        if(p.y>H()*0.52) p.life=0;
      }else{
        p.x+=p.vx; p.y+=p.vy; p.rot=(p.rot||0)+(p.vr||0);
        if(p.decay<0.005) p.vy+=0.02;   // 飘落物轻微重力
        p.life-=(p.decay||0.02);
        draw(p);
      }
    }
    parts=parts.filter(p=>p.life>0 && p.y<H()+40 && p.x>-50 && p.x<W()+50);

    for(const r of rings){
      r.r+=3.4; r.life-=r.decay;
      ctx.beginPath();
      if(r.arc){ ctx.arc(r.x,r.y,r.r,Math.PI,0); }
      else { ctx.arc(r.x,r.y,r.r,0,tau); }
      ctx.lineWidth=r.lw*r.life;
      ctx.strokeStyle=r.color+Math.max(0,r.life).toFixed(2)+')';
      ctx.stroke();
    }
    rings=rings.filter(r=>r.life>0 && r.r<r.max);

    for(const s of streaks){
      s.x+=s.vx; s.y+=s.vy; s.life-=s.decay;
      ctx.globalAlpha=Math.max(0,s.life);
      ctx.beginPath(); ctx.moveTo(s.x,s.y); ctx.lineTo(s.x-s.len*Math.sign(s.vx),s.y);
      ctx.strokeStyle='rgba(190,245,255,0.8)'; ctx.lineWidth=2; ctx.stroke(); ctx.globalAlpha=1;
    }
    streaks=streaks.filter(s=>s.life>0 && s.x>-50 && s.x<W()+50);

    if(elapsed>3200){ clear(); running=false; window.__fxBurst=0; return; }
    raf=requestAnimationFrame(frame);
  }

  return {
    play,
    stop(){ clear(); running=false; cancelAnimationFrame(raf); ctx.clearRect(0,0,W(),H()); },
    list:['smash','blast','dodge','heart','star','sparkle','petal','confetti','snow','bubble','note','anger','sweat','tear','money','clover','rainbow','firework']
  };
}
