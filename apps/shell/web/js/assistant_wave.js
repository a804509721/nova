/**
 * 招手姿态：AI 生成的真抬臂 pose + 手掌局部摆动。
 *
 * 关键：canvas 全权绘制整张 pose（调用方会隐藏 img），
 * 先把掌部区域擦掉，再只画摆动的手掌——否则底图手掌 + canvas 手掌会重影。
 * 只有手掌在动，身体/头/另一只手全是静态 pose，不是整图动。
 *
 * 接口：createWave(canvas, baseUrl) -> Promise<{ start(ms), stop(), active }>
 */
const SRC_W = 768, SRC_H = 1024;
const HAND_BOX = [175, 28, 300, 138];        // 掌部裁图在原图的位置
const PIVOT = [215, 128];                     // 腕关节（旋转支点）

export function createWave(canvas, baseUrl) {
  if (!canvas || !canvas.getContext) return Promise.resolve(null);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  const url = baseUrl || '/assets/assistant/puppet_v2';

  const load = src => new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => rej(new Error('wave layer load fail: ' + src));
    im.src = src;
  });

  return Promise.all([
    load(url + '/wave_pose.webp'),
    load(url + '/wave_hand.webp'),
  ]).then(([pose, hand]) => {
    let raf = 0, t0 = 0, dur = 0, active = false, destroyed = false;

    function fit() {
      const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
      const r = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width * dpr));
      const h = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      return Math.min(w / SRC_W, h / SRC_H) || 1;
    }

    function frame(now) {
      if (destroyed || !active) return;
      const k = fit();
      const el = now - t0;
      if (el > dur) { stop(); return; }
      raf = requestAnimationFrame(frame);

      // 摆手：约 2.6Hz，幅度 12°，起止收势
      const env = Math.min(1, el / 200, (dur - el) / 280);
      const ang = Math.sin(el / 1000 * Math.PI * 2 * 2.6) * 12 * Math.max(0, env) * Math.PI / 180;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // 1) 底图 pose 整张（居中按 k 缩放）
      const dw = SRC_W * k, dh = SRC_H * k;
      const ox = (canvas.width - dw) / 2, oy = (canvas.height - dh) / 2;
      ctx.drawImage(pose, ox, oy, dw, dh);

      // 2) 擦掉底图掌部区域（避免双掌重影）
      const [l, tp, r, b] = HAND_BOX;
      ctx.clearRect(ox + l * k - 3, oy + tp * k - 3, (r - l) * k + 6, (b - tp) * k + 6);

      // 3) 只画摆动的手掌，绕腕关节转（统一用 canvas 绝对坐标）
      const pivotX = ox + PIVOT[0] * k, pivotY = oy + PIVOT[1] * k;
      const hx = ox + l * k, hy = oy + tp * k;
      ctx.save();
      ctx.translate(pivotX, pivotY);
      ctx.rotate(ang);
      ctx.translate(-pivotX, -pivotY);
      ctx.drawImage(hand, hx, hy, (r - l) * k, (b - tp) * k);
      ctx.restore();
    }

    function start(ms) {
      stop();
      active = true; t0 = performance.now(); dur = ms || 2600;
      raf = requestAnimationFrame(frame);
    }
    function stop() {
      active = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (ctx && canvas.width) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    return {
      start, stop,
      get active() { return active; },
      destroy() { destroyed = true; stop(); },
    };
  });
}
