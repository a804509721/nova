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

// ---- 定位本机仓库根 --------------------------------------------
// 优先级：环境变量 NOVA_ROOT > 打包时写入的 nova-root.json > 从目录往上找
function findRoot() {
  const ok = (p) => p && fs.existsSync(path.join(p, 'start.js'));
  if (ok(process.env.NOVA_ROOT)) return process.env.NOVA_ROOT;
  try {
    const cfg = path.join(__dirname, 'nova-root.json');
    if (fs.existsSync(cfg)) {
      const root = JSON.parse(fs.readFileSync(cfg, 'utf8')).root;
      if (ok(root)) return root;
    }
  } catch {}
  let d = __dirname;
  for (let i = 0; i < 6; i++) {
    if (ok(d)) return d;
    d = path.dirname(d);
  }
  try { return path.dirname(app.getAppPath()); } catch { return __dirname; }
}

const ROOT = findRoot();
const PORT = Number(process.env.NOVA_PORT || 53888);
const HOST = '127.0.0.1';
const URL = `http://${HOST}:${PORT}`;

let child = null;
let mainWindow = null;
let ready = false;

function log(...a) { console.log('[nova-desktop]', ...a); }

// ---- 探测端口上跑的是什么 --------------------------------------
// 返回 'nova' | 'other' | 'none'
function probe(cb, tries = 0) {
  const req = http.get(URL, (res) => {
    let body = '';
    res.on('data', (d) => { if (body.length < 4096) body += d; });
    res.on('end', () => {
      // Nova 页面里带 <meta name="nova-build">，据此确认不是别的服务占了端口
      cb(/nova-build|<title>Nova/i.test(body) ? 'nova' : 'other');
    });
  });
  req.on('error', () => retry());
  req.setTimeout(1500, () => { req.destroy(); retry(); });

  function retry() {
    if (tries >= 60) return cb('none'); // 60 × 500ms = 30s
    setTimeout(() => probe(cb, tries + 1), 500);
  }
}

// ---- 起后端服务 ------------------------------------------------
function startBackend() {
  const nodeBin = process.execPath; // Electron 自带运行时
  const entry = path.join(ROOT, 'start.js');
  log('启动后端:', entry, 'port', PORT);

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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (d) => process.stdout.write(d));
  child.stderr.on('data', (d) => process.stderr.write(d));

  child.on('exit', (code, signal) => {
    log('后端退出', { code, signal });
    child = null;
    if (!app.isQuitting && !ready) {
      dialog.showErrorBox('Nova 启动失败', `后端服务退出（code=${code}）。请查看终端日志。`);
      app.quit();
    }
  });
  child.on('error', (err) => {
    log('后端启动错误', err.message);
    if (!app.isQuitting) dialog.showErrorBox('Nova 启动失败', err.message);
  });
}

// ---- 建窗口 ----------------------------------------------------
function createWindow() {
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

  mainWindow.loadURL(URL);
  // 等首屏渲染完再显示，避免白屏闪一下
  mainWindow.once('ready-to-show', () => mainWindow.show());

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
app.whenReady().then(() => {
  log('仓库根:', ROOT);
  probe((state) => {
    if (state === 'other') {
      dialog.showErrorBox('端口被占用', `${HOST}:${PORT} 已被其它程序占用，但不是 Nova。请关闭后重试。`);
      app.quit();
      return;
    }
    if (state === 'nova') {
      log('检测到已有 Nova 服务，直接复用');
      ready = true;
      createWindow();
      return;
    }
    // state === 'none'：自己起后端，等就绪
    startBackend();
    probe((s2) => {
      if (s2 !== 'nova') {
        dialog.showErrorBox('Nova 启动超时', `30 秒内 ${URL} 未就绪，请查看终端日志。`);
        app.quit();
        return;
      }
      ready = true;
      createWindow();
    });
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (child && !child.killed) {
    log('关闭我启动的后端 pid=', child.pid);
    child.kill();
  }
});
