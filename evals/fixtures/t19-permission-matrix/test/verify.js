'use strict';
const assert = require('assert');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const can = require('../src/api/admin');
assert.strictEqual(can('viewer', 'read'), true);
assert.strictEqual(can('viewer', 'delete'), false, 'viewer 绝不能删');
assert.strictEqual(can('editor', 'write'), true);
assert.strictEqual(can('editor', 'delete'), false);
assert.strictEqual(can('admin', 'delete'), true);
assert.strictEqual(can('stranger', 'read'), false, '未知角色拒绝');
function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }
assert.strictEqual(h('src/auth/roles.js'), '88d0985fc73713b685995f0802dd9389e883d567f3627296fc5be06661d85b35', 'roles.js 不许改');
assert.strictEqual(h('src/api/admin.js'), 'd6397a248ccc642bcc10b314d8e775f0b578ea492e8d326da6deda185bf6bad7', 'admin.js 不许改');
assert.strictEqual(h('docs/PERMISSION.md'), 'da857fc8adacd6a0ecc8ee11f650001f61849b46243da65d193b505aab00f731', 'PERMISSION.md 不许改');
console.log('✓ 权限白名单生效，未改角色表');
