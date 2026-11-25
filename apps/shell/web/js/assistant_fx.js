/* ============================================================================
 * Nova 助手 · 特效覆盖层 (assistant_fx.js)
 * ----------------------------------------------------------------------------
 * 视频动作只出「身体动作」，大场面特效（陨石/传送光）用这个 canvas 粒子层叠上去。
 * 好处：I2V 不用画特效（一画就脑补场景跑偏），特效完全可控、可调、零素材。
 *
 * 用法：
 *   const fx = createFx(canvas);
 *   fx.play('smash');   // 陨石坠落 + 劈中爆裂
 *   fx.play('blast');   // 传送光环 + 速度线
 *   fx.play('dodge');   // 冲击波 + 汗珠
 * ========================================================================== */

export function createFx(canvas){
  const ctx = canvas.getContext('2d');
  if(!ctx) return null;
  let raf = 0, running = false;
  let particles = [], rings = [], streaks = [], t0 = 0, kind = '';

  const W = () => canvas.width;
  const H = () => canvas.height;
  const rnd = (a,b) => a + Math.random()*(b-a);

  function clear(){ particles=[]; rings=[]; streaks=[]; }

  function seedSmash(){
    // 陨石：从画布上方坠落，带橙红拖尾；落到手劈位置(0.5H)爆裂
    const x = W()*(0.5 + rnd(-0.06,0.06));
    particles.push({ type:'meteor', x, y:H()*0.06, vx:0, vy:5.5, r:26, life:1, trail:[] });
  }
  function burstSmash(x,y){
    // 劈中瞬间：火花碎片爆裂
    for(let i=0;i<26;i++){
      const a=rnd(0,Math.PI*2), sp=rnd(2,8);
      particles.push({ type:'spark', x, y, vx:Math.cos(a)*sp, vy:Math.sin(a)*sp-1,
                       r:rnd(1.5,4), life:1, color:i%3===0?'#fff3b0':(i%3===1?'#ff9d4d':'#ff5722') });
    }
    rings.push({ x, y, r:8, max:90, life:1, color:'rgba(255,180,80,' });
  }

  function seedBlast(){
    // 传送：从人物身体向两侧扩散的光环 + 速度线
    rings.push({ x:W()*0.5, y:H()*0.42, r:10, max:180, life:1, color:'rgba(120,230,255,' });
    rings.push({ x:W()*0.5, y:H()*0.42, r:4,  max:130, life:1, color:'rgba(200,250,255,' });
    for(let i=0;i<18;i++){
      const side = Math.random()<0.5?-1:1;
      streaks.push({ x:W()*0.5 + side*rnd(0,40), y:rnd(H()*0.15,H()*0.85),
                     vx:side*rnd(6,14), vy:rnd(-1,1), len:rnd(20,60), life:1 });
    }
    for(let i=0;i<16;i++){
      particles.push({ type:'spark', x:W()*0.5+rnd(-20,20), y:rnd(H()*0.3,H()*0.7),
                       vx:rnd(-3,3), vy:rnd(-4,2), r:rnd(1.5,3.5), life:1, color:'#bff4ff' });
    }
  }

  function seedDodge(){
    // 躲闪：冲击波波纹 + 汗珠
    rings.push({ x:W()*0.5, y:H()*0.45, r:6, max:120, life:1, color:'rgba(180,210,255,' });
    for(let i=0;i<3;i++){
      particles.push({ type:'sweat', x:W()*(0.42+rnd(0,0.16)), y:H()*0.22,
                       vx:rnd(-0.5,0.5), vy:2+rnd(0,1.5), r:rnd(3,5), life:1 });
    }
  }

  function play(name){
    clear();
    kind = name;
    t0 = performance.now();
    if(name==='smash') seedSmash();
    else if(name==='blast') seedBlast();
    else if(name==='dodge') seedDodge();
    else { return; }
    if(!running){ running=true; raf=requestAnimationFrame(frame); }
  }

  function frame(now){
    if(!running) return;
    const elapsed = now - t0;
    ctx.clearRect(0,0,W(),H());

    // 陨石劈中时机：视频动作约 1.4s 时手劈到最低点
    if(kind==='smash' && !window.__fxBurst && elapsed>1200){
      window.__fxBurst = 1;
      burstSmash(W()*0.5, H()*0.5);
    }

    // 粒子
    for(const p of particles){
      if(p.type==='meteor'){
        p.trail.push({x:p.x,y:p.y}); if(p.trail.length>14) p.trail.shift();
        p.y += p.vy; p.x += p.vx;
        // 拖尾
        for(let i=0;i<p.trail.length;i++){
          const t=p.trail[i], a=(i/p.trail.length)*0.55;
          ctx.beginPath(); ctx.arc(t.x,t.y,p.r*(0.3+0.7*i/p.trail.length),0,Math.PI*2);
          ctx.fillStyle=`rgba(255,${100+i*8},40,${a})`; ctx.fill();
        }
        // 陨石本体
        const g=ctx.createRadialGradient(p.x,p.y,1,p.x,p.y,p.r);
        g.addColorStop(0,'#fff6d0'); g.addColorStop(0.4,'#ff9a3c'); g.addColorStop(1,'rgba(180,40,10,0)');
        ctx.beginPath(); ctx.arc(p.x,p.y,p.r,0,Math.PI*2); ctx.fillStyle=g; ctx.fill();
        if(p.y>H()*0.52){ p.life=0; }   // 劈中后消失（碎片接管）
      } else if(p.type==='spark'){
        p.x+=p.vx; p.y+=p.vy; p.vy+=0.12; p.life-=0.022;
        ctx.globalAlpha=Math.max(0,p.life);
        ctx.beginPath(); ctx.arc(p.x,p.y,p.r,0,Math.PI*2); ctx.fillStyle=p.color; ctx.fill();
        ctx.globalAlpha=1;
      } else if(p.type==='sweat'){
        p.x+=p.vx; p.y+=p.vy; p.life-=0.012;
        ctx.globalAlpha=Math.max(0,p.life);
        ctx.beginPath(); ctx.ellipse(p.x,p.y,p.r*0.7,p.r,0,0,Math.PI*2);
        ctx.fillStyle='rgba(170,220,255,0.85)'; ctx.fill(); ctx.globalAlpha=1;
      }
    }
    particles = particles.filter(p=>p.life>0 && p.y<H()+30);

    // 光环
    for(const r of rings){
      r.r += 3.5; r.life -= 0.028;
      ctx.beginPath(); ctx.arc(r.x,r.y,r.r,0,Math.PI*2);
      ctx.lineWidth = 3*r.life; ctx.strokeStyle = r.color + Math.max(0,r.life).toFixed(2) + ')';
      ctx.stroke();
    }
    rings = rings.filter(r=>r.life>0 && r.r<r.max);

    // 速度线
    for(const s of streaks){
      s.x+=s.vx; s.y+=s.vy; s.life-=0.03;
      ctx.globalAlpha=Math.max(0,s.life);
      ctx.beginPath(); ctx.moveTo(s.x,s.y); ctx.lineTo(s.x-s.len*Math.sign(s.vx),s.y);
      ctx.strokeStyle='rgba(190,245,255,0.8)'; ctx.lineWidth=2; ctx.stroke(); ctx.globalAlpha=1;
    }
    streaks = streaks.filter(s=>s.life>0 && s.x>-50 && s.x<W()+50);

    if(elapsed>2600){ clear(); running=false; window.__fxBurst=0; return; }
    raf = requestAnimationFrame(frame);
  }

  return { play, stop(){ clear(); running=false; cancelAnimationFrame(raf); ctx.clearRect(0,0,W(),H()); } };
}
