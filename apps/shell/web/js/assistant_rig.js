/* ============================================================================
 * Nova 助手 · 2D 网格形变引擎 (assistant_rig.js)
 * ----------------------------------------------------------------------------
 * 不切图、不依赖 Live2D/Cubism：把整张透明立绘铺到一张三角网格上，
 * 在顶点着色器里按身体分区权重做参数化形变 —— 呼吸 / 点头 / 歪头 /
 * 摇摆 / 弹跳 / 眨眼 / 发梢摆动，全部「算」出来，不是预存视频。
 *
 * 设计约束：
 *   - 单文件、零依赖、原生 WebGL1（老浏览器也能跑）
 *   - 脸不变形：头部只做小幅刚体位移，绝不拉伸五官
 *   - WebGL 不可用 / 纹理加载失败 → 返回 null，调用方优雅降级回 <img>
 *   - 常驻 rAF 但只画 768 顶点，开销约等于一个 CSS 动画
 *
 * 用法：
 *   const rig = await createRig(canvas, '/assets/assistant/idle.png');
 *   rig.set('breathe', 1);          // 持续参数（0~1）
 *   rig.pulse('nod', 1, 500);       // 一次性脉冲，500ms 衰减到 0
 *   rig.destroy();
 * ========================================================================== */

const VS = `
precision highp float;
attribute vec2 aPos;   // 归一化坐标，原点左上，x/y ∈ [0,1]
attribute vec2 aUV;    // 纹理坐标，原点左下（配合 UNPACK_FLIP_Y）
uniform float uBreathe;
uniform float uNod;
uniform float uTilt;
uniform float uSway;
uniform float uBounce;
uniform float uHair;
uniform float uTime;
uniform vec2 uFitScale;   // 纹理宽高比 → 画布的 contain 缩放；默认 (1,1) 保持老母版行为
varying vec2 vUV;

float band(float v, float a, float b, float c, float d){
  return smoothstep(a,b,v) * (1.0 - smoothstep(c,d,v));
}

void main(){
  vec2 p = aPos;
  vec2 uv = aUV;

  // ---- 身体分区（按母版 768x1024 标定，y 从顶部 0 到底部 1）----
  float head   = 1.0 - smoothstep(0.15, 0.22, uv.y);              // 头+脸
  float torso  = band(uv.y, 0.18, 0.24, 0.42, 0.50);              // 躯干
  // 发摆遮罩：只在 y<0.34 的两侧长发（发梢到肩），绝不碰腿/躯干
  float hairY  = 1.0 - smoothstep(0.28, 0.38, uv.y);
  float hairL  = band(uv.x, 0.02, 0.08, 0.26, 0.32) * hairY;
  float hairR  = band(uv.x, 0.68, 0.74, 0.92, 0.98) * hairY;
  float hair   = clamp(hairL + hairR, 0.0, 1.0);

  // ---- 呼吸：躯干横向扩 + 肩线上抬，头不动（幅度调到肉眼可见）----
  p.x += (uv.x - 0.5) * uBreathe * 0.045 * torso;
  p.y -= uBreathe * 0.016 * torso * (0.5 + 0.5*sin(uTime*1.7));

  // ---- 点头：头部前倾（整体刚体下移+微缩，不拉伸五官）----
  p.y += uNod * 0.048 * head;
  p.x += uNod * (uv.x - 0.5) * 0.055 * head;

  // ---- 歪头：整图绕脚底旋转（10° 左右，明显但不夸张）----
  float a = uTilt * 0.17;
  vec2 c = vec2(0.5, 0.98);
  float ca = cos(a), sa = sin(a);
  vec2 q = p - c;
  p = c + vec2(ca*q.x - sa*q.y, sa*q.x + ca*q.y);

  // ---- 摇摆：整体左右平移，脚固定 ----
  p.x += uSway * 0.050 * (1.0 - uv.y*0.85);

  // ---- 弹跳：整体上下，落地时压扁 ----
  p.y -= uBounce * 0.060;
  p.x += uBounce * (uv.x-0.5) * 0.030 * (1.0 - uv.y);

  // 眨眼不在顶点阶段做（会拉走像素留洞），交给片元着色器采样偏移

  // ---- 发梢摆动：两侧头发左右摆，越往下摆幅越大 ----
  p.x += uHair * 0.048 * hair * (0.35 + 0.65*uv.y);

  // ---- 宽高比适配：网格是 0..1 铺满画布的，瘦长母版必须按 contain 缩回原始比例，
  //      否则 768×1785 的图被拉到画布的 0.75 宽高比 → 横向胖 1.7 倍。
  //      绕脚底中心缩放，保证人物立足点不动。 ----
  p = (p - vec2(0.5, 0.98)) * uFitScale + vec2(0.5, 0.98);

  gl_Position = vec4(p.x*2.0-1.0, 1.0-p.y*2.0, 0.0, 1.0);
  vUV = uv;
}
`;

const FS = `
precision mediump float;
uniform sampler2D uTex;
varying vec2 vUV;
void main(){
  vec4 c = texture2D(uTex, vUV);
  if(c.a < 0.01) discard;
  gl_FragColor = c;
}
`;

function compile(gl, type, src){
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)){
    const err = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error('shader: ' + err);
  }
  return s;
}

function makeGrid(nx, ny){
  // 每个格点两个三角形；坐标归一化左上原点，uv 左下原点（flipY）
  const pos = [], uv = [];
  for(let j=0; j<ny; j++){
    for(let i=0; i<nx; i++){
      const x = i/(nx-1), y = j/(ny-1);
      pos.push(x, y);
      uv.push(x, 1-y);
    }
  }
  const idx = [];
  for(let j=0; j<ny-1; j++){
    for(let i=0; i<nx-1; i++){
      const a = j*nx+i, b = a+1, c = a+nx, d = c+1;
      idx.push(a,b,c, b,d,c);
    }
  }
  return { pos:new Float32Array(pos), uv:new Float32Array(uv), idx:new Uint16Array(idx) };
}

/**
 * 创建形变引擎。异步：等纹理加载完才 resolve。
 * @returns {Promise<object|null>} null 表示不支持/加载失败，调用方降级
 */
export async function createRig(canvas, imgSrc, opt={}){
  const gl = canvas.getContext('webgl', { alpha:true, premultipliedAlpha:true, antialias:true })
          || canvas.getContext('experimental-webgl', { alpha:true, antialias:true });
  if(!gl) return null;

  let prog;
  try{
    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if(!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  }catch(e){
    console.warn('[rig] WebGL 初始化失败，降级静态图', e);
    return null;
  }
  gl.useProgram(prog);

  // 网格密度：眼睛带窄（y≈0.125±0.03），32 行时一行≈0.03 刚好压不到，
  // 加密到 48 行 → 一行≈0.021，眨眼能精确作用在眼区不牵连整张脸
  const grid = makeGrid(opt.nx || 32, opt.ny || 48);
  const bufPos = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bufPos);
  gl.bufferData(gl.ARRAY_BUFFER, grid.pos, gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const bufUV = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bufUV);
  gl.bufferData(gl.ARRAY_BUFFER, grid.uv, gl.STATIC_DRAW);
  const aUV = gl.getAttribLocation(prog, 'aUV');
  gl.enableVertexAttribArray(aUV);
  gl.vertexAttribPointer(aUV, 2, gl.FLOAT, false, 0, 0);

  const bufIdx = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufIdx);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.idx, gl.STATIC_DRAW);

  const U = {};
  for(const k of ['uBreathe','uNod','uTilt','uSway','uBounce','uHair','uTime','uTex','uFitScale'])
    U[k] = gl.getUniformLocation(prog, k);

  // 纹理（等加载完再 render，否则画空白）
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0,0,0,0]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const img = new Image();
  img.crossOrigin = 'anonymous';
  const loaded = new Promise((resolve, reject)=>{
    img.onload = ()=>{
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      // contain 适配：把母版宽高比映射到画布宽高比，只缩不拉。
      // 白发 768×1024≈0.75 对画布 176×240≈0.733 → 系数≈0.98，肉眼无变化；
      // 灰衣 768×1785≈0.43 → 横向缩到 ≈0.59，不再胖一圈。
      const canvasAspect = canvas.clientWidth && canvas.clientHeight
        ? canvas.clientWidth / canvas.clientHeight : 176 / 240;
      const texAspect = img.naturalWidth / img.naturalHeight;
      const fitX = Math.min(1, texAspect / canvasAspect);
      const fitY = Math.min(1, canvasAspect / texAspect);
      gl.uniform2f(U.uFitScale, fitX, fitY);
      resolve(true);
    };
    img.onerror = ()=>reject(new Error('纹理加载失败: ' + imgSrc));
  });
  img.src = imgSrc;
  try{ await loaded; }
  catch(e){ console.warn('[rig]', e.message, '降级静态图'); return null; }

  gl.uniform1i(U.uTex, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);

  // 参数：base 持续值 + pulse 一次性衰减值
  const NAMES = ['breathe','nod','tilt','sway','bounce','hair'];
  const base = {}, pulse = {}, decay = {}, t0 = {};
  for(const n of NAMES){ base[n]=0; pulse[n]=0; decay[n]=400; t0[n]=0; }
  let breathAuto = true;   // 自动呼吸（待机时常开）
  const autoHair = opt.autoHair !== false;   // 白发两侧垂肩长发才摆；马尾角色关掉，免得摆到肩膀上
  let running = true, raf = 0, visible = true;

  function val(n, now){
    let v = base[n];
    if(pulse[n] > 0.001){
      const k = Math.max(0, 1 - (now - t0[n])/decay[n]);
      v += pulse[n] * k * k;   // 二次衰减，起落自然
    }
    return Math.max(-1, Math.min(1, v));
  }

  function frame(now){
    if(!running) return;
    if(visible){
      const t = now/1000;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0,0,0,0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const br = breathAuto ? (0.35 + 0.32*Math.sin(t*1.8)) : 0;
      gl.uniform1f(U.uBreathe, Math.max(base.breathe, br) + val('breathe',now)-base.breathe);
      gl.uniform1f(U.uNod,    val('nod',now));
      gl.uniform1f(U.uTilt,   val('tilt',now));
      gl.uniform1f(U.uSway,   val('sway',now));
      gl.uniform1f(U.uBounce, val('bounce',now));
      gl.uniform1f(U.uHair,   autoHair ? (val('hair',now) || (0.25*Math.sin(t*0.9))) : 0);
      gl.uniform1f(U.uTime,   t);
      gl.drawElements(gl.TRIANGLES, grid.idx.length, gl.UNSIGNED_SHORT, 0);
    }
    raf = requestAnimationFrame(frame);
  }
  raf = requestAnimationFrame(frame);

  return {
    ready: true,
    gl, canvas,
    /** 持续参数：值 0~1，-1~1 也可（方向） */
    set(name, v){ if(name in base) base[name] = v; },
    /** 一次性脉冲：amp 幅度，dur 毫秒衰减到 0 */
    pulse(name, amp=1, dur=400){
      if(!(name in pulse)) return;
      pulse[name] = amp; decay[name] = dur; t0[name] = performance.now();
    },
    /** 自动呼吸开关 */
    autoBreathe(on){ breathAuto = !!on; },
    /** 播放时暂停渲染（视频动作接管） */
    setVisible(v){ visible = !!v; canvas.style.display = visible ? '' : 'none'; },
    /** 完整动作：按名字播一段组合动画 */
    act(name){
      switch(name){
        case 'nod':    this.pulse('nod', 1, 520); break;
        case 'tilt':   this.pulse('tilt', 1, 900); break;
        case 'sway':   this.pulse('sway', 1, 1200); break;
        case 'bounce': this.pulse('bounce', 1, 500); break;
        case 'hair':   this.pulse('hair', 1, 1400); break;
        case 'happy':  this.pulse('bounce', 1, 480); this.pulse('sway', 0.6, 900); break;
        case 'shy':    this.pulse('tilt', 0.8, 900); this.pulse('nod', 0.5, 600); break;
        case 'think':  this.pulse('tilt', 0.55, 1400); this.pulse('nod', 0.4, 800); break;
      }
    },
    destroy(){
      running = false;
      cancelAnimationFrame(raf);
      gl.deleteTexture(tex);
      gl.deleteBuffer(bufPos); gl.deleteBuffer(bufUV); gl.deleteBuffer(bufIdx);
      gl.deleteProgram(prog);
    }
  };
}
