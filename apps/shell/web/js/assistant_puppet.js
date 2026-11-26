/**
 * Nova 助手 · 多图层皮套 (assistant_puppet.js)
 *
 * 四个图层各自独立变换，不再整张立绘平移缩放：
 *   base   躯干 + 腿 + 长发（静止，锚点在地面）
 *   arm_l  左臂（绕肩关节转）
 *   arm_r  右臂（绕肩关节转）
 *   head   脸 + 刘海 + 护目镜（绕脖子转，可点头/歪头）
 *
 * 接口与 assistant_rig.js 保持一致，调用方无感：
 *   const p = await createPuppet(canvas, '/assets/assistant/puppet');
 *   p.set('tilt', 1); p.pulse('nod', 1, 300); p.act('wave'); p.autoBreathe(true);
 */
const NAMES = ['breathe', 'nod', 'tilt', 'sway', 'bounce', 'hair'];

export function createPuppet(canvas, baseUrl) {
  if (!canvas || !canvas.getContext) return Promise.resolve(null);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);

  const SRC = 768;                       // 素材逻辑宽度
  const load = src => new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('图层加载失败: ' + src));
    im.src = src;
  });

  const url = baseUrl || '/assets/assistant/puppet';
  const files = {
    base: url + '/base.webp',
    arm_l: url + '/arm_l.webp',
    arm_r: url + '/arm_r.webp',
    head: url + '/head.webp',
  };

  // 关节支点（素材坐标，跟 cut_layers.py 一致）
  const PIVOT = { arm_l: [306, 238], arm_r: [438, 238], head: [372, 214] };

  return Promise.all([
    load(files.base), load(files.arm_l), load(files.arm_r), load(files.head),
  ]).then(([base, armL, armR, head]) => {
    const L = { base, arm_l: armL, arm_r: armR, head };

    // ---- 通道：持续值 + 一次性脉冲 ----
    const base8 = {}, puls = {}, decay = {}, t0 = {};
    NAMES.forEach(n => { base8[n] = 0; puls[n] = 0; decay[n] = 400; t0[n] = 0; });
    let cur = {};                         // 平滑后的显示值
    NAMES.forEach(n => cur[n] = 0);

    let visible = true, auto = true, raf = 0, last = 0, t = 0, destroyed = false;
    let acts = [];                        // 临时动作队列 {name, until, v}

    function fit() {
      const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
      const r = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width * dpr));
      const hgt = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
      return Math.min(w / SRC, hgt / (SRC * 1024 / 768)) || 1;
    }

    function drawLayer(img, pivot, angle, dx, dy, k) {
      ctx.save();
      if (pivot) {
        const px = pivot[0] * k, py = pivot[1] * k;
        ctx.translate(px + dx, py + dy);
        ctx.rotate(angle);
        ctx.translate(-px, -py);
      } else {
        ctx.translate(dx, dy);
      }
      ctx.drawImage(img, 0, 0, SRC * k, (SRC * 1024 / 768) * k);
      ctx.restore();
    }

    const rad = d => d * Math.PI / 180;

    function frame(now) {
      if (destroyed) return;
      raf = requestAnimationFrame(frame);
      const dt = Math.min(60, now - (last || now)); last = now;
      t += dt / 1000;

      const k = fit();
      if (!visible) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }

      // 脉冲衰减
      const dtm = dt;
      for (const n of NAMES) {
        if (puls[n]) {
          t0[n] += dtm;
          if (t0[n] >= decay[n]) { puls[n] = 0; }
          else { puls[n] *= Math.exp(-dtm / (decay[n] * 0.55)); }
        }
      }
      // 平滑到目标
      for (const n of NAMES) {
        const tgt = base8[n] + puls[n];
        cur[n] += (tgt - cur[n]) * Math.min(1, dt / 55);
      }

      // 自动待机：呼吸 + 重心微漂 + 缓慢左右看（只动关节，不动整图）
      const br = auto ? Math.sin(t * 1.5) : 0;
      const sl = auto ? Math.sin(t * 0.55) : 0;
      const look = auto ? Math.sin(t * 0.28) : 0;

      const nod = cur.nod, tilt = cur.tilt, sway = cur.sway, bounce = cur.bounce, hair = cur.hair;

      // 头：歪头用旋转，点头用竖向位移 + 一点旋转
      const headAng = rad((tilt + look * 0.6) * 11 + nod * 2.4 + sl * 1.0);
      const headDy = (-nod * 4.2 - Math.abs(bounce) * 1.6 - br * 1.0) * k;

      // 臂：左右反向摆，绕肩转；bounce 时一起抬一点
      const armSwing = sway * 9.0 + bounce * 3.4 + sl * 2.4 + br * 1.0;
      const armLAng = rad(armSwing + hair * 0.8);
      const armRAng = rad(-armSwing - hair * 0.8);

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // 1) 底座（不缩放不位移，锚点稳）
      drawLayer(L.base, null, 0, 0, 0, k);
      // 2) 双臂
      drawLayer(L.arm_l, PIVOT.arm_l, armLAng, 0, 0, k);
      drawLayer(L.arm_r, PIVOT.arm_r, armRAng, 0, 0, k);
      // 3) 头
      drawLayer(L.head, PIVOT.head, headAng, 0, headDy, k);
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
          wave: () => { this.pulse('sway', 1, 900); this.pulse('tilt', 0.6, 900); },
          nod: () => { this.pulse('nod', 1, 340); },
          shake: () => { this.pulse('tilt', 1, 620); },
          jump: () => { this.pulse('bounce', 1, 520); },
        };
        (M[name] || (() => this.pulse(name, 1, 500)))();
      },
      autoBreathe(on) { auto = !!on; },
      setVisible(v) { visible = !!v; },
      destroy() { destroyed = true; cancelAnimationFrame(raf); },
      get channels() { return NAMES.slice(); },
    };
  });
}

export const PUPPET_NAMES = NAMES;
