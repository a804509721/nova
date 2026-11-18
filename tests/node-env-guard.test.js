'use strict';
// 远程节点子进程 env 白名单：主令牌绝不能继承给模型执行的任意命令。
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildChildEnv } = require('../apps/shell/agent-node/lib/child-env');

const poisoned = {
  PATH: '/usr/bin',
  HOME: '/home/node',
  SystemRoot: 'C:\\Windows',
  NOVA_TOKEN: 'a'.repeat(64),
  NOVA_NODE_TOKEN: 'b'.repeat(64),
  GATEWAY_TOKEN: 'c'.repeat(64),
  OPENAI_API_KEY: 'sk-SECRET',
  ANTHROPIC_API_KEY: 'sk-SECRET',
  AWS_SECRET_ACCESS_KEY: 'SECRET',
  MY_PASSWORD: 'SECRET',
  HARMLESS: 'keep-only-if-allowed',
};

test('主令牌与所有 *_KEY/*_SECRET/*_PASSWORD 都不进子进程', () => {
  const env = buildChildEnv(poisoned, '');
  for (const k of ['NOVA_TOKEN', 'NOVA_NODE_TOKEN', 'GATEWAY_TOKEN',
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_PASSWORD']) {
    assert.equal(Object.hasOwn(env, k), false, `${k} 不该被继承`);
  }
});

test('系统必需变量保留', () => {
  const env = buildChildEnv(poisoned, '');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/node');
  assert.equal(env.SystemRoot, 'C:\\Windows');
});

test('额外白名单只放行显式列出的键，且不能是敏感键', () => {
  const env = buildChildEnv(poisoned, 'HARMLESS, NOVA_TOKEN');
  assert.equal(env.HARMLESS, 'keep-only-if-allowed');
  // 即便误写进 extra，主令牌仍被拒绝
  assert.equal(Object.hasOwn(env, 'NOVA_TOKEN'), false);
});
