/**
 * Nova 助手 · 多图层皮套 v2（六层 + 肘关节）
 *
 *   base    躯干 + 腿 + 长发（静止）
 *   upper_l/r 肩甲 + 上臂（绕肩转）
 *   fore_l/r  前臂 + 腕带 + 手套（先绕肘转，再继承肩旋转）
 *   head    脸 + 刘海 + 护目镜（绕脖子转）
 *
 * 前臂的肘角是「相对肩的补偿」，待机时两臂反向微曲，
 * 让直筒手臂看起来有关节，而不是一根棍子在摆。
 *
 * 大动作（招手/挥拳/拍肩）仍由真实视频素材承担，
 * 皮套只负责待机呼吸、左右看、说话点头这类连续微动。
 *
 * 接口与 assistant_rig.js / puppet v1 完全一致。
 */
const NAMES = ['breathe', 'nod', 'tilt', 'sway', 'bounce', 'hair', 'elbow'];

export function createPuppet(canvas, baseUrl) {
  if (!canvas || !canvas.getContext) return Promise.resolve(null);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);

  const SRC = 768;
  const HGT = 1024;
  const load = src => new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('图层加载失败: ' + src));
    im.src = src;
  });

  const url = baseUrl || '/assets/assistant/puppet_v2';
  const files = {
    base: url + '/base.webp',
    upper_l: url + '/upper_l.webp',
    fore_l: url + '/fore_l.webp',
    upper_r: url + '/upper_r.webp',
    fore_r: url + '/fore_r.webp',
    head: url + '/head.webp',
  };
  const PIVOT = {
    upper_l: [306, 250], upper_r: [438, 250],
    fore_l: [281, 385], fore_r: [463, 385],
    head: [372, 214],
  };

  return Promise.all(Object.values(files).map(load)).then(imgs => {
    const L = {};
    Object.keys(files).forEach((n, i) => { L[n] = imgs[i]; });

    // ---- 通道 ----
    const base8 = {}, puls = {}, decay = {}, t0 = {}, cur = {};
    NAMES.forEach(n => { base8[n] = 0; puls[n] = 0; decay[n] = 400; t0[n] = 0; cur[n] = 0; });

    let visible = true, auto = true, raf = 0, last = 0, t = 0, destroyed = false;

    function fit() {
      const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
      const r = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width * dpr));
      const hgt = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
      return Math.min(w / SRC, hgt / HGT) || 1;
    }

    function pivotTransform(p, ang, k) {
      ctx.translate(p[0] * k, p[1] * k);
      ctx.rotate(ang);
      ctx.translate(-p[0] * k, -p[1] * k);
    }
    function paint(img, k) { ctx.drawImage(img, 0, 0, SRC * k, HGT * k); }
    const rad = d => d * Math.PI / 180;

    function frame(now) {
      if (destroyed) return;
      raf = requestAnimationFrame(frame);
      const dt = Math.min(60, now - (last || now)); last = now;
      t += dt / 1000;

      const k = fit();
      if (!visible) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }

      // 脉冲衰减 + 平滑
      for (const n of NAMES) {
        if (puls[n]) {
          t0[n] += dt;
          if (t0[n] >= decay[n]) puls[n] = 0;
          else puls[n] *= Math.exp(-dt / (decay[n] * 0.55));
        }
        const tgt = base8[n] + puls[n];
        cur[n] += (tgt - cur[n]) * Math.min(1, dt / 55);
      }

      // 待机：呼吸 + 重心漂移 + 缓慢左右看
      const br = auto ? Math.sin(t * 1.5) : 0;
      const sl = auto ? Math.sin(t * 0.55) : 0;
      const look = auto ? Math.sin(t * 0.28) : 0;
      // 手臂自然微曲：呼吸时肘角轻微收放，两臂相反
      const elb = auto ? Math.sin(t * 0.92 + 0.6) : 0;

      const nod = cur.nod, tilt = cur.tilt, sway = cur.sway;
      const bounce = cur.bounce, hair = cur.hair;
      const elbow = cur.elbow;

      // 头
      const headAng = rad((tilt + look * 0.6) * 11 + nod * 2.4 + sl * 1.0);
      const headDy = (-nod * 4.2 - Math.abs(bounce) * 1.6 - br * 1.0) * k;

      // 肩：左右反向摆；肘：与肩反向补偿 + 呼吸微曲
      const swing = sway * 9.0 + bounce * 3.4 + sl * 2.4 + br * 1.0;
      const shL = rad(swing + hair * 0.8);
      const shR = rad(-swing - hair * 0.8);
      const elL = rad(-(swing * 1.35) - elbow * 5.5 - elb * 3.2 - br * 0.8);
      const elR = rad(swing * 1.35 + elbow * 5.5 + elb * 3.2 + br * 0.8);

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // 1) 底座
      paint(L.base, k);

      // 2) 左臂：上臂绕肩 → 前臂在肩坐标系里绕肘
      ctx.save();
      pivotTransform(PIVOT.upper_l, shL, k);
      paint(L.upper_l, k);
      ctx.save();
      pivotTransform(PIVOT.fore_l, elL, k);
      paint(L.fore_l, k);
      ctx.restore();
      ctx.restore();

      // 3) 右臂
      ctx.save();
      pivotTransform(PIVOT.upper_r, shR, k);
      paint(L.upper_r, k);
      ctx.save();
      pivotTransform(PIVOT.fore_r, elR, k);
      paint(L.fore_r, k);
      ctx.restore();
      ctx.restore();

      // 4) 头
      ctx.save();
      pivotTransform(PIVOT.head, headAng, k);
      ctx.translate(0, headDy);
      paint(L.head, k);
      ctx.restore();
    }

    raf = requestAnimationFrame(frame);

    return {
      set(name, v) { if (name in base8) base8[name] = v; },
      pulse(name, v, ms) {
        if (!(name in puls)) return;
        puls[name] = v; t0[name] = 0; decay[name] = Math.max(60, ms || 400);
      },
      act(name) {
        const M = {
          wave: () => { this.pulse('sway', 1, 900); this.pulse('elbow', 0.8, 900); this.pulse('tilt', 0.6, 900); },
          nod: () => { this.pulse('nod', 1, 340); },
          shake: () => { this.pulse('tilt', 1, 620); },
          jump: () => { this.pulse('bounce', 1, 520); },
          think: () => { this.pulse('tilt', 0.7, 1200); this.pulse('elbow', 0.5, 1200); },
        };
        (M[name] || (() => this.pulse(name, 1, 500)))();
      },
      autoBreathe(on) { auto = !!on; },
      setVisible(v) { visible = !!v; },
      destroy() { destroyed = true; cancelAnimationFrame(raf); },
      get channels() { return NAMES.slice(); },
      get layerCount() { return Object.keys(L).length; },
    };
  });
}

export const PUPPET_NAMES = NAMES;
