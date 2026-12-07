// ============================================================
// Nova Desktop — Electron 主进程
//
// 职责只有一件：把"开浏览器访问 localhost"换成"开一个应用窗口"。
// 业务代码（Node 外壳 + Python 内核 + Web 前端）一行不动，全部复用。
//
// 「本机可跑版」策略：
//   exe 不内嵌代码副本，直接指向本机仓库（默认 D:\aiworkspace\nova）。
//   好处：用户 pull 了新代码，双击 exe 就是最新的——不会出现"打包时
//   用了旧代码"的问题；也避开了 376MB venv 路径硬编码的坑。
//
// 启动流程：
//   1. 探测 127.0.0.1:<port> 是否已有 Nova 服务（浏览器版可能开着）
//      - 有 → 直接开窗复用，不重复起后端，也不在退出时误杀它
//      - 无 → spawn node start.js --no-open，轮询就绪后开窗
//   2. 创建 BrowserWindow 加载 http://127.0.0.1:<port>（无地址栏标签页）
//   3. 退出时只关掉"我自己起的"后端
// ============================================================
'use strict';

const { app, BrowserWindow, dialog, shell } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');

// ---- 定位本机仓库根 --------------------------------------------
// 这里踩过一个 portable 的坑：electron-builder 的 portable target 双击时
// 会先把程序解压到 %TEMP%\<随机目录>，process.execPath 指向的是临时目录里
// 那份 exe，不是用户双击的原文件。所以"exe 同目录"必须读
// PORTABLE_EXECUTABLE_DIR（builder 注入的原始位置），不能靠 execPath 推。
//
// 优先级：NOVA_ROOT > portable/可执行文件同目录（及同级 nova/ 子目录）
//        > 用户上次选的目录 > 打包写入的 nova-root.json > 往上找 > 弹窗让选
function userRootFile() {
  try { return path.join(app.getPath('userData'), 'nova-root.json'); } catch { return ''; }
}

function findRoot() {
  const ok = (p) => { try { return !!p && fs.existsSync(path.join(p, 'start.js')); } catch { return false; } };
  const fromFile = (f) => {
    if (!f) return null;
    try { const r = JSON.parse(fs.readFileSync(f, 'utf8')).root; return ok(r) ? r : null; } catch { return null; }
  };

  // 1. 环境变量：脚本和调试用，显式覆盖一切
  if (ok(process.env.NOVA_ROOT)) return process.env.NOVA_ROOT;

  // 2. 包里自带的代码（extraResources/nova-root）。
  //    有这个就说明是自包含发行包：优先用它，保证 exe 和代码是同一版本，
  //    也不再依赖用户机器上恰好有一份 nova 仓库。
  try {
    const bundled = path.join(process.resourcesPath || '', 'nova-root');
    if (ok(bundled)) return bundled;
  } catch {}

  // 3. exe 真正所在的目录。portable 会把它注入成环境变量；
  //    非 portable（解压版/开发跑）时退回 execPath 的目录
  const exeDirs = [];
  if (process.env.PORTABLE_EXECUTABLE_DIR) exeDirs.push(process.env.PORTABLE_EXECUTABLE_DIR);
  try { exeDirs.push(path.dirname(process.execPath)); } catch {}
  for (const b of exeDirs) {
    if (ok(b)) return b;
    if (ok(path.join(b, 'nova'))) return path.join(b, 'nova');
  }

  // 4. 用户上一次手动选过的目录
  const remembered = fromFile(userRootFile());
  if (remembered) return remembered;

  // 5. 打包时写入的 nova-root.json（开发者本机路径，换机器必然失效）
  const packed = fromFile(path.join(__dirname, 'nova-root.json'));
  if (packed) return packed;

  // 6. 往上找：装成 srcdir 形态或从仓库内部启动时能命中
  for (const start of [__dirname, process.cwd()]) {
    let d = start;
    for (let i = 0; i < 6; i++) {
      if (ok(d)) return d;
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return null; // 交给 pickRoot() 弹窗
}

/** 找不到仓库就让人指一下，选完记进 userData，下次不用再选。 */
function pickRoot() {
  const r = dialog.showOpenDialogSync({
    title: '选择 Nova 目录',
    message: '选你 clone 下来的 nova 文件夹（里面应该有 start.js 和 apps 文件夹）',
    buttonLabel: '用这个目录',
    properties: ['openDirectory'],
  });
  const dir = r && r[0];
  if (!dir) return null;
  if (!fs.existsSync(path.join(dir, 'start.js'))) {
    dialog.showErrorBox('这个目录不像 Nova 仓库', `在 ${dir} 里没找到 start.js。\n请选仓库根目录（能看到 apps、kernel 的那一层）。`);
    return null;
  }
  try {
    const f = userRootFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ root: dir }, null, 2));
  } catch {}
  return dir;
}

// ---- 包内自带的 Python ----------------------------------------
// 发行包把 python-3.11 embeddable + 内核依赖一起塞进 resources/python，
// 于是对方机器不需要装 Python、不需要联网 pip。找不到就返回空串，
// 让 start.js 走原来的「找系统 python / 建 venv」老路。
function findBundledPython() {
  const ok = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const cands = [];
  try { if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'python', 'python.exe')); } catch {}
  // 开发态：desktop/ 旁边就是 vendor/python
  cands.push(path.join(__dirname, '..', 'vendor', 'python', 'python.exe'));
  return cands.find(ok) || '';
}

let ROOT = findRoot();
const BUNDLED_PYTHON = findBundledPython();
// 端口必须是"实际监听的那个"。
// 原来这里是 const，写死 53888，而后端 apps/shell/src/index.js 在 EADDRINUSE 时
// 会自己 +1..+20 避让 —— 于是窗口 loadURL 的还是 53888，连到一个不存在的端口，
// 表现就是"窗口开着但内核连不上 / 第一句话必失败"。
// 现在改成运行时填：先抢一个真正空闲的端口再交给后端，它就不用避让了；
// 万一还是避让了，再从它的 stdout 里纠正过来。
const HOST = '127.0.0.1';
let PORT = Number(process.env.NOVA_PORT || 53888);
let URL = `http://${HOST}:${PORT}`;
// 后端是否已经报过自己的真实端口。没报之前不能凭 53888 上"有人守着"就认定
// 那是我们刚起的后端 —— 那可能是上一个没关掉的 Nova 实例。
let shellReportedPort = false;

let child = null;
let mainWindow = null;
let ready = false;
let starting = false;
// 自动重启记录：后端非正常退出时把窗口救回来，但绝不允许无限重启
// （配置错了会变成"每秒弹一次窗"，比不重启更烦人）
const restartStamps = [];
const RESTART_MAX = 5;              // 5 分钟内最多重启 5 次
const RESTART_WINDOW_MS = 5 * 60 * 1000;
let restartTimer = null;

function log(...a) {
  const line = '[nova-desktop] ' + a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  // 打包成 exe 后 stdout 是黑洞：双击启动没有控制台，出问题时用户只会看到
  // 一个「Error」框，谁也没法排查。所以每条日志同时落盘到 userData。
  try {
    const d = app.getPath('userData');
    fs.mkdirSync(d, { recursive: true });
    fs.appendFileSync(path.join(d, 'desktop.log'), new Date().toISOString() + ' ' + line + '\n');
  } catch {}
}

// GUI 双击启动时任何未捕获异常都会让窗口直接消失，用户只看到"闪一下就没了"。
// 记下来继续活着，比什么都强。
process.on('uncaughtException', (e) => {
  try { log('未捕获异常（已拦下，应用继续运行）:', (e && e.stack) || e); } catch {}
});
process.on('unhandledRejection', (e) => {
  try { log('未处理的 Promise 拒绝:', (e && e.message) || e); } catch {}
});

function logFile() {
  try { return path.join(app.getPath('userData'), 'desktop.log'); } catch { return '(不可用)'; }
}

// ---- 探测端口上跑的是什么 --------------------------------------
// 返回 'nova' | 'other' | 'none'
//
// 这里改过一版：原来直接用 http.get，结果连 127.0.0.1 时 socket 卡在 SYN_SENT，
// Windows 的 SYN 重试要 21 秒才失败，而 req.setTimeout 只对已建立的连接生效，
// 管不到挂起的握手 —— 于是每次双击都要干等半分钟才见窗口，像死机。
// 现在先用 net 短超时探端口，端口通不通 800ms 内就有答案。
function probePort(cb, tries = 0, maxTries = 60) {
  const sock = new net.Socket();
  let done = false;
  const finish = (open) => {
    if (done) return;
    done = true;
    try { sock.destroy(); } catch {}
    cb(open);
  };
  sock.setTimeout(800);
  sock.once('connect', () => finish(true));
  sock.once('timeout', () => finish(false));
  sock.once('error', () => finish(false));
  try { sock.connect(PORT, HOST); } catch { finish(false); }
  return;
}

function probe(cb, tries = 0, maxTries = 60) {
  probePort((open) => {
    if (!open) {
      if (tries >= maxTries) return cb('none');
      return setTimeout(() => probe(cb, tries + 1, maxTries), 400);
    }
    // 端口有人守着，再确认是不是 Nova（别的程序占了要报错，不能瞎起）
    const req = http.get(URL, (res) => {
      let body = '';
      res.on('data', (d) => { if (body.length < 4096) body += d; });
      res.on('end', () => cb(/nova-build|<title>Nova/i.test(body) ? 'nova' : 'other'));
    });
    req.on('error', () => cb('other'));
    req.setTimeout(2000, () => { req.destroy(); cb('other'); });
  });
}

// ---- 起后端服务 ------------------------------------------------
// 端口是"运行期才知道的"：后端遇到 EADDRINUSE 会自己 +1 避让，并把真实端口
// 打进一行日志。这里解析那行日志把 PORT/URL 纠正过来，窗口才不会连错。//   [nova] Nova 工作台已启动 at http://127.0.0.1:53889
//   [nova] 端口已避让：53888 → 53889（可用 NOVA_PORT 固定）
function absorbPortFromLog(text) {
  const s = String(text || '');
  // 只认"已启动"那行，避免把避让提示里的旧端口当成结果
  const m = s.match(/工作台已启动\s+at\s+https?:\/\/[^\s:]+:(\d+)/);
  if (!m) return;
  const p = Number(m[1]);
  shellReportedPort = true;
  if (!p || p === PORT) return;
  const prev = PORT;
  PORT = p;
  URL = `http://${HOST}:${p}`;
  log(`后端实际端口 ${p}（原定 ${prev}），窗口地址已同步`);
}

function startBackend(isRestart) {
  if (starting) return;
  starting = true;
  const nodeBin = process.execPath; // Electron 自带运行时
  const entry = path.join(ROOT, 'start.js');
  log(isRestart ? '重启后端:' : '启动后端:', entry, 'port', PORT);
  log('execPath=' + nodeBin);
  log('PORTABLE_EXECUTABLE_DIR=' + (process.env.PORTABLE_EXECUTABLE_DIR || '(无)'));
  log('NOVA_PYTHON=' + (BUNDLED_PYTHON || '(未自带，用系统 python)'));
  if (!fs.existsSync(entry)) {
    log('start.js 不存在，放弃启动');
    if (!app.isQuitting) dialog.showErrorBox('找不到 start.js', entry + '\n请检查目录是否正确。');
    starting = false;
    return;
  }

  // 注意：这里必须用 pipe，不能把日志文件的 fd 直接塞给子进程。
  // Windows 上给 spawn 传 fs.openSync 的 fd，Electron 子进程会拿不到有效句柄，
  // 直接退出 code=5 且一个字都不输出——排查了半天才发现是这个。
  // 防 EPIPE 的办法改成"绝不写主进程 stdout"，见下面的 echo。
  child = spawn(nodeBin, [entry, '--no-open'], {
    cwd: ROOT,
    env: {
      ...process.env,
      // process.execPath 是 electron.exe；让它以纯 Node 模式跑 start.js。
      // 不写死这个变量：打包后从资源管理器双击启动时没有宿主注入的
      // ELECTRON_RUN_AS_NODE，会开出第二个 Electron 窗口而不是后端服务。
      ELECTRON_RUN_AS_NODE: '1',
      NOVA_ROOT: ROOT,
      NOVA_PORT: String(PORT),
      NOVA_DESKTOP: '1',
      // 自带运行时优先。kernel-entry.js 第一顺位就认这个变量，
      // 指到包里的 python.exe 后，内核彻底不依赖用户机器上的 Python。
      ...(BUNDLED_PYTHON ? { NOVA_PYTHON: BUNDLED_PYTHON } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // 关键：后端不能留在这个 Electron 进程的 Job Object 里。
    // 实测（Windows + 智能应用控制机器）：外壳进程里异步 spawn 子进程会偶发
    // code=5 ACCESS_DENIED、stderr 全空；同一时刻 spawnSync 却完全正常。
    // 三层链（Electron → node → python）里任何一层被 Job 限制，下一层就起不来，
    // 表现出来就是"第一句话报内核进程意外退出"。detached 让 node 脱离这个 Job，
    // 它再 spawn python 时就不会继承限制。
    // 不影响退出清理：before-quit 里用 taskkill /T 按 pid 树杀，跨 Job 一样有效。
    detached: process.platform === 'win32',
  });

  // 只写日志文件。GUI 双击启动没有控制台，写 process.stdout 会抛 EPIPE，
  // 管道一断子进程跟着 broken pipe 死掉——就是"双击闪一下就没了"。
  const echo = (d) => {
    try { fs.appendFileSync(logFile(), d.toString()); } catch {}
    try { absorbPortFromLog(d.toString()); } catch {}
    try { if (process.stdout && process.stdout.writable) process.stdout.write(d); } catch {}
  };
  child.stdout.on('data', echo);
  child.stderr.on('data', echo);

  child.on('exit', (code, signal) => {
    log('后端退出', { code, signal });
    child = null;
    starting = false;
    if (app.isQuitting) return;
    if (!ready) {
      // 首次就起不来：这是环境问题（端口/依赖），重试没意义，直接报
      dialog.showErrorBox('Nova 启动失败',
        `后端服务退出（code=${code}，signal=${signal || '无'}）。\n\n日志：${logFile()}`);
      app.quit();
      return;
    }
    // 已经开着窗口时后端死了 —— 用户嘴里的"崩了"就是这个。
    // 以前这里只打一行日志，窗口留着、所有请求都失败，看上去像整个应用废了。
    scheduleRestart();
  });
  child.on('error', (err) => {
    log('后端启动错误', err.message);
    starting = false;
    if (!app.isQuitting) dialog.showErrorBox('Nova 启动失败', err.message);
  });
}

// 非正常退出后的自愈：退避重试 → 就绪 → 刷新窗口
function scheduleRestart() {
  const now = Date.now();
  while (restartStamps.length && now - restartStamps[0] > RESTART_WINDOW_MS) restartStamps.shift();
  if (restartStamps.length >= RESTART_MAX) {
    log('5 分钟内已重启', restartStamps.length, '次，停止自动重启');
    dialog.showErrorBox(
      'Nova 后端反复退出',
      `后端在 5 分钟内退出了 ${restartStamps.length} 次，已停止自动重启。\n\n` +
      `崩溃现场在：${path.join(ROOT, 'data', 'crashes')}\n` +
      `日志在：${path.join(ROOT, 'data', 'logs')}\n\n` +
      '请查看后重启应用。'
    );
    return;
  }
  restartStamps.push(now);
  const delay = Math.min(1000 * Math.pow(2, restartStamps.length - 1), 15000);
  log(`后端将在 ${delay}ms 后自动重启（第 ${restartStamps.length}/${RESTART_MAX} 次）`);
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    startBackend(true);
    probe((s) => {
      if (s !== 'nova') {
        log('重启后探活失败，继续退避重试');
        starting = false;
        if (!app.isQuitting) scheduleRestart();
        return;
      }
      log('后端已恢复，刷新窗口');
      if (mainWindow && !mainWindow.isDestroyed()) {
        // 刷新而不是只等 WS 重连：崩过一次的页面状态不可信。
        // 会话内容在服务端（ws-replay + store），刷新不丢消息。
        mainWindow.webContents.reload();
      }
    });
  }, delay);
}

// ---- 建窗口 ----------------------------------------------------
function createWindow() {
  log('创建窗口… URL=' + URL);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'Nova',
    backgroundColor: '#0f141b',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.loadURL(URL).catch((e) => log('loadURL 失败:', (e && e.message) || e));
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => log('页面加载失败', code, desc));
  // 等首屏渲染完再显示，避免白屏闪一下
  mainWindow.once('ready-to-show', () => { log('ready-to-show，显示窗口'); mainWindow.show(); });
  // 兜底：ready-to-show 在个别环境（无 GPU/远程桌面）不触发，窗口就永远藏着。
  // 3 秒后无论如何先显示出来，白屏也比"双击没反应"强。
  setTimeout(() => {
    try {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        log('ready-to-show 未触发，兜底显示窗口');
        mainWindow.show();
      }
    } catch {}
  }, 3000);

  // 外部链接用系统浏览器打开，别在应用窗口里跳走
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http') && !url.startsWith(URL)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ---- 应用生命周期 ----------------------------------------------
// 单实例锁：多开是这套东西最隐蔽的坑。
// 用户机器上实测出现过 5 个 Nova.exe、4 个 python.exe —— 每次双击不关闭就再来一个，
// 端口一层层避让，旧实例的后端还占着 53888，新窗口连到旧后端或者干脆连不上，
// 表现就是"一会儿好一会儿又报错"。第二个实例直接把已有窗口叫到前面然后退出。
app.requestSingleInstanceLock() ? null : app.quit();
app.on('second-instance', () => {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  } catch {}
});

app.whenReady().then(() => {
  // 找不到仓库先让人指路，别带着一个空 ROOT 往下跑
  // （原版直接兜底成 app.getAppPath() 的上级，那是个解压临时目录，
  //  spawn 一个不存在的 start.js，最后只报「启动超时」，没人知道为什么）
  if (!ROOT) {
    ROOT = pickRoot();
    if (!ROOT) {
      if (!app.isQuitting) dialog.showErrorBox('找不到 Nova 代码', '没选到包含 start.js 的目录，无法启动。');
      app.quit();
      return;
    }
  }
  log('仓库根:', ROOT);
  if (!fs.existsSync(path.join(ROOT, 'start.js'))) {
    dialog.showErrorBox('Nova 代码不完整', `${ROOT}\n里没有 start.js。请在仓库目录执行 git pull 后重试。`);
    app.quit();
    return;
  }
  // 直接起后端，不再先探测"是不是已经有服务在跑"。
  // 原因：这台机器上连本地回环端口会卡在 SYN_SENT（安全软件丢弃回包），
  // net/http 的 timeout 都管不住挂起的握手，一次探测白等 20 多秒，
  // 双击体验就像死机。后端自己会处理端口占用（避让到 53889），
  // 重复双击最多多一个闲置进程，比每次等你半分钟强。
  startBackend();
  // 5 分钟上限：首次启动要建 venv、装 Python 依赖，30 秒根本不够。
  // 后端进程真死了会由 child 的 exit 事件提前弹错，不用等到这里超时。
  probe((s2) => {
    // 探到 53888 上有个 Nova、但我们自己起的后端一个端口都没报 ——
    // 说明那是上一个没关掉的实例（或者别的窗口起的），连过去会用旧代码旧配置。
    // 让它自己关掉，我们换一个端口重来，而不是欢天喜地开个连错地方的窗口。
    if (!shellReportedPort && child) {
      log('探测到的 Nova 不是本次启动的后端，换端口重启后端');
      PORT += Math.floor(Math.random() * 40) + 20;
      URL = `http://${HOST}:${PORT}`;
      try { child.kill(); } catch {}
      child = null;
      starting = false;
      // 重新走一轮：startBackend 会用新 PORT
      setTimeout(() => {
        startBackend();
        probe((s3) => afterProbe(s3), 0, 600);
      }, 500);
      return;
    }
    afterProbe(s2);
  }, 0, 600);
});

function afterProbe(s2) {
  if (s2 === 'other') {
    starting = false;
    dialog.showErrorBox('端口被占用', `${HOST}:${PORT} 被其它程序占用，但那个不是 Nova。\n请关掉它后重试，或用 NOVA_PORT 换一个端口。`);
    app.quit();
    return;
  }
  if (s2 !== 'nova') {
    starting = false;
    dialog.showErrorBox('Nova 启动超时',
      `5 分钟内 ${URL} 未就绪。\n\n请把这行路径下的日志发出来：\n${logFile()}`);
    app.quit();
    return;
  }
  starting = false;
  ready = true;
  createWindow();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  clearTimeout(restartTimer);
  if (child && !child.killed) {
    log('关闭我启动的后端 pid=', child.pid);
    // 整棵树一起关：后端下面还挂着 Python 内核，只杀 node 会留下一堆
    // 孤儿 python.exe 继续占内存和端口，下次启动就"端口被占用"。
    if (process.platform === 'win32' && child.pid) {
      try {
        const { execFileSync } = require('child_process');
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      } catch { try { child.kill(); } catch {} }
    } else {
      try { child.kill(); } catch {}
    }
  }
});
