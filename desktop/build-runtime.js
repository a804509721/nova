#!/usr/bin/env node
// ============================================================
// 构建「自带 Python 运行时」（desktop/vendor/python）
//
//   node desktop/build-runtime.js          全新构建
//   node desktop/build-runtime.js --force  删掉重来
//
// 为什么要它：
//   发行包要"双击即用"，就不能指望对方机器装了 Python、也不能指望能连
//   pypi。做法是把 python-3.11 embeddable 解出来，把 kernel/pyproject.toml
//   里的运行时依赖直接装进它的 Lib/site-packages，最后删掉 pip 之类的
//   构建期垃圾。产物体积约 120MB，跑起来不需要网络。
//
// 产物不入库（147MB/一堆 .dll），所以这套步骤必须可复现，写死在脚本里。
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const https = require('https');

const PY_VER = '3.11.9';
const IS_WIN = process.platform === 'win32';

const VENDOR = path.join(__dirname, 'vendor');
const PYDIR = path.join(VENDOR, 'python');
const ZIP = path.join(VENDOR, `python-${PY_VER}-embed-amd64.zip`);
const PYEXE = path.join(PYDIR, IS_WIN ? 'python.exe' : 'bin/python');

const c = {
  dim: s => `\x1b[2m${s}\x1b[0m`,
  ok: s => `\x1b[32m${s}\x1b[0m`,
  warn: s => `\x1b[33m${s}\x1b[0m`,
  err: s => `\x1b[31m${s}\x1b[0m`,
};
const step = (n, m) => console.log(`${c.dim(`[${n}/6]`)} ${m}`);

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向过多'));
    https.get(url, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        return download(res.headers.location, dest, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`${url} → HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0;
      const out = fs.createWriteStream(dest);
      res.on('data', (d) => {
        got += d.length;
        if (total) process.stdout.write(`\r  ${(got / 1048576).toFixed(1)}/${(total / 1048576).toFixed(1)} MB`);
      });
      res.pipe(out);
      out.on('finish', () => {
        process.stdout.write('\r\x1b[K');
        // 服务端偶尔提前断流，长度对不上就当失败，别把半个 zip 当成品
        if (total && got !== total) return reject(new Error(`下载不完整 ${got}/${total} 字节，请重跑`));
        resolve();
      });
      out.on('error', reject);
    }).on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 退出码 ${r.status}`);
  return r;
}

/** 从 kernel/pyproject.toml 读运行时依赖，避免和源码里那份清单漂移 */
function kernelDeps() {
  const toml = fs.readFileSync(path.join(__dirname, '..', 'kernel', 'pyproject.toml'), 'utf8');
  const block = toml.match(/^dependencies\s*=\s*\[([\s\S]*?)\]/m);
  if (!block) throw new Error('kernel/pyproject.toml 里没找到 dependencies');
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

async function main() {
  if (fs.existsSync(PYDIR)) {
    // 不在这里 rm -rf：python 解出来上万个小文件，一体化删除在带保护的环境里
    // 会被拦，也会误伤。要重建就手动删掉 desktop/vendor/python 再跑一次。
    console.log(c.warn('  已存在 desktop/vendor/python —— 要用新的就手动删掉它再跑'));
    return;
  }
  fs.mkdirSync(VENDOR, { recursive: true });

  step(1, `下载 python-${PY_VER} embeddable`);
  if (!fs.existsSync(ZIP)) {
    await download(`https://www.python.org/ftp/python/${PY_VER}/python-${PY_VER}-embed-amd64.zip`, ZIP);
  }
  console.log(c.dim(`  ${(fs.statSync(ZIP).size / 1048576).toFixed(1)} MB`));

  step(2, '解压');
  if (IS_WIN) {
    run('powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${ZIP}' -DestinationPath '${PYDIR}' -Force`]);
  } else {
    fs.mkdirSync(PYDIR, { recursive: true });
    run('unzip', ['-oq', ZIP, '-d', PYDIR]);
  }

  step(3, '打开 site-packages');
  // embeddable 默认把 site 关掉、也没有 site-packages 目录：不改 _pth 的话
  // 装进去的包一律 import 不到
  const pth = path.join(PYDIR, 'python311._pth');
  fs.writeFileSync(pth, 'python311.zip\n.\nLib\\site-packages\n\nimport site\n');
  fs.mkdirSync(path.join(PYDIR, 'Lib', 'site-packages'), { recursive: true });

  step(4, 'bootstrap pip');
  const getpip = path.join(VENDOR, 'get-pip.py');
  if (!fs.existsSync(getpip)) await download('https://bootstrap.pypa.io/get-pip.py', getpip);
  run(PYEXE, [getpip, '--no-warn-script-location', '-q']);

  step(5, '安装内核依赖');
  const deps = kernelDeps();
  console.log(c.dim('  ' + deps.join(' ')));
  // 不指定镜像：清华/阿里在这台网络上会 403，官方源反而通
  run(PYEXE, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location',
    '--retries', '3', '--timeout', '60', ...deps]);

  // pip / setuptools 运行时用不到，占约 25MB。这里不删（上万个小文件一体化删除
  // 容易被环境拦），改由 electron-builder 的 extraResources filter 排除，
  // 见 desktop/package.json 里的 !Lib/site-packages/pip/** 那几行。

  step(6, '自检');
  const check = spawnSync(PYEXE, ['-c',
    'import httpx, yaml, aiosqlite, git, pydantic, openai, mcp, paramiko; print("deps ok")'],
    { encoding: 'utf8' });
  process.stdout.write('  ' + (check.stdout || '') + (check.stderr || ''));
  if (check.status !== 0) throw new Error('依赖自检失败');

  const mb = (n) => (n / 1048576).toFixed(0);
  const size = dirSize(PYDIR);
  console.log(c.ok(`\n  完成  ${PYDIR}  ${mb(size)} MB`));
}

function dirSize(d) {
  let s = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    s += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return s;
}

main().catch((e) => {
  console.error(c.err('\n  构建失败：' + e.message));
  process.exit(1);
});
