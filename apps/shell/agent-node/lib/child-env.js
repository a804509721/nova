'use strict';
/**
 * 远程节点 → agent 子进程的环境变量白名单。
 *
 * 为什么不能再用 `env: process.env`：
 *   节点进程自己的 env 里就有 NOVA_TOKEN（见 server.js 顶部 + .env）。
 *   一旦全量继承，被提示注入的模型随便执行一句 `echo $NOVA_TOKEN`
 *   就能拿到控制中心主令牌，完成提权 + 横向移动，绕过所有上层鉴权。
 *
 * 与主仓 `apps/shell/src/config.js:50-52` 的原则对齐：
 *   密钥不进 process.env，也就不该被 spawn 继承。
 *
 * 模型自己的 key 应该配在 agent 自己的配置里（~/.codex/auth.json、
 * ~/.hermes/.env 等），不要靠节点进程 env 透传。确实需要透传的个别变量，
 * 在节点 .env 里用 NODE_ALLOWED_ENV=FOO,BAR 显式列出。
 */

// 运行进程必需的系统变量（不含任何凭据语义）
const BASE_ENV_KEYS = [
  'PATH', 'PATHEXT',
  'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR',
  'SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC',
  'LANG', 'LC_ALL', 'TERM', 'NO_COLOR', 'FORCE_COLOR',
];

/**
 * @param {Record<string,string>} source 通常是 process.env
 * @param {string} extraSpec 逗号分隔的额外允许键（NODE_ALLOWED_ENV）
 * @returns {Record<string,string>} 只含白名单键的新对象
 */
// 即便被误写进 NODE_ALLOWED_ENV，这些模式也绝不透传（防手滑防图省事）
const SENSITIVE_KEY = /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?)(?:$|_)/i;

function isSensitive(k) {
  return SENSITIVE_KEY.test(k) || /^NOVA_/i.test(k);
}

function buildChildEnv(source, extraSpec) {
  const src = source || {};
  const out = {};
  for (const k of BASE_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) out[k] = src[k];
  }
  const extras = String(extraSpec || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const k of extras) {
    if (isSensitive(k)) continue;
    if (Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined) out[k] = src[k];
  }
  return out;
}

module.exports = { buildChildEnv, BASE_ENV_KEYS, isSensitive };
