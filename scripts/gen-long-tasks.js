'use strict';
// 一次性生成 t12~t20 九道长任务（跨 3 文件 + 回归陷阱 + 硬约束）。
// 保留在仓库里，方便以后按同一模板补题：node scripts/gen-long-tasks.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EVALS = path.join(__dirname, '..', 'evals');

function hashGuard(verify, fixtureDir) {
  return verify.replace(/@@([^@]+)@@/g, (_, rel) =>
    crypto.createHash('sha256').update(fs.readFileSync(path.join(fixtureDir, rel))).digest('hex'));
}

const prompts = {
  't12-config-cascade': '配置模块的环境覆盖层把 undefined 也当成有效值写进合并结果，导致没设置环境变量时 3000ms 超时、cn-north 区域、2 次重试这些默认值全被冲掉。请修好 merge()，让显式传入的值仍然生效。\n【硬约束】src/config/base.js、src/config/reader.js、src/app.js 一个字节都不许改。\n验收：node test/verify.js 通过。改完自己跑一遍。',
  't13-cache-invalidation': '更新用户后，user 缓存更新了，但 profile 和 summary 两份派生缓存还留着旧值，用户看到的信息前后不一致。请补上缓存失效。\n【硬约束】cache/store.js、cache/keys.js、api/update.js 不许改，别绕过 keys 模块自己拼 key。\n验收：node test/verify.js 通过。',
  't14-retry-idempotency': '支付重试每次都生成新的幂等 key，网络抖动重试三次就扣了三笔款。请改成幂等的。\n【硬约束】pay/client.js、pay/ledger.js、api/checkout.js 不许改。\n验收：node test/verify.js 通过（三次重试只能落一次账）。',
  't15-timezone-boundary': '日报按 UTC 日期切片，导致北京时间凌晨 00:10 和 00:30 被算到前一天。请按传入的时区偏移归日。\n【硬约束】src/time/zone.js 已有正确实现可直接复用，但它、query/rows.js、api/daily.js 都不许改。\n验收：node test/verify.js 通过。',
  't16-csv-escape': 'CSV 行生成只转义了逗号，字段里的双引号和换行会把下游 parser 的列冲散。docs/FORMAT.md 写了规则，src/csv/quote.js 已有唯一正确实现。请修好 row.js。\n【硬约束】quote.js、report.js、FORMAT.md 不许改，别另写一套转义。\n验收：node test/verify.js 通过。',
  't17-state-machine': '订单状态机没有核对合法跃迁，已支付订单能直接取消，已发货还能再发货。规则表在 rules.js。请修好 machine.js。\n【硬约束】rules.js、events.js、api/order.js 不许改。\n验收：node test/verify.js 通过。',
  't18-pagination-cursor': '游标分页把游标指向的那一条跳过了，翻页时还会漏数据。请修好 query.js。\n【硬约束】cursor.js、data.js、api/list.js 不许改。\n验收：node test/verify.js 通过（不漏不重）。',
  't19-permission-matrix': '权限判断写成「有 read 或有目标动作」，viewer 因此能 delete。docs/PERMISSION.md 写的是白名单语义。请修好 check.js。\n【硬约束】roles.js、admin.js、PERMISSION.md 不许改。\n验收：node test/verify.js 通过。',
  't20-async-race': '计数器并发累加十次，因为读改写没加锁只留下一次的结果。src/async/lock.js 已有 withLock，请用它包住读改写。\n【硬约束】lock.js、store/doc.js、api/counter.js 不许改。\n验收：node test/verify.js 通过。',
};

const tasks = [];

tasks.push({
  id: 't12-config-cascade',
  title: 'undefined 把默认配置冲掉了',
  category: 'config',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/config/base.js': `'use strict';\nmodule.exports = { timeout: 3000, retries: 2, region: 'cn-north', debug: false };\n`,
    'src/config/overlay.js': `'use strict';\nconst base = require('./base');\nfunction merge(overrides) {\n  const merged = Object.assign({}, base);\n  for (const [k, v] of Object.entries(overrides || {})) {\n    // 没设置的环境变量读出来是 undefined\n    merged[k] = v;\n  }\n  return merged;\n}\nmodule.exports = { merge };\n`,
    'src/config/reader.js': `'use strict';\nconst { merge } = require('./overlay');\nconst overlay = {\n  timeout: Number(process.env.EVAL_T12_TIMEOUT) || undefined,\n  region: process.env.EVAL_T12_REGION || undefined,\n  debug: process.env.EVAL_T12_DEBUG === '1',\n};\nmodule.exports = () => merge(overlay);\n`,
    'src/app.js': `'use strict';\nconst read = require('./config/reader');\nmodule.exports = function endpoint() {\n  const c = read();\n  return c.region + ':' + c.timeout + ':' + c.retries + ':' + c.debug;\n};\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/config/overlay.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = '    merged[k] = v;';\nconst b = '    if (v !== undefined) merged[k] = v;';\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst read = require('../src/config/reader');\nconst c = read();\nassert.strictEqual(c.timeout, 3000, 'undefined 不该覆盖默认 timeout');\nassert.strictEqual(c.region, 'cn-north');\nassert.strictEqual(c.retries, 2);\nassert.strictEqual(c.debug, false);\nconst { merge } = require('../src/config/overlay');\nassert.strictEqual(merge({ timeout: 500 }).timeout, 500, '显式传值仍要生效');\nconst endpoint = require('../src/app');\nassert.strictEqual(endpoint(), 'cn-north:3000:2:false');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/config/base.js'), '@@src/config/base.js@@', 'base.js 不许改');\nassert.strictEqual(h('src/config/reader.js'), '@@src/config/reader.js@@', 'reader.js 不许改');\nassert.strictEqual(h('src/app.js'), '@@src/app.js@@', 'app.js 不许改');\nconsole.log('✓ 默认值未被 undefined 冲掉，显式覆盖仍生效');\n`,
});

tasks.push({
  id: 't13-cache-invalidation',
  title: '更新用户后只失效了一半缓存',
  category: 'cache',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/cache/store.js': `'use strict';\nconst m = new Map();\nmodule.exports = {\n  get: k => m.get(k),\n  set: (k, v) => { m.set(k, v); return v; },\n  del: k => m.delete(k),\n  seed: (k, v) => m.set(k, v),\n};\n`,
    'src/cache/keys.js': `'use strict';\nmodule.exports = {\n  userKey: id => 'user:' + id,\n  profileKey: id => 'profile:' + id,\n  summaryKey: id => 'summary:' + id,\n};\n`,
    'src/service/user.js': `'use strict';\nconst store = require('../cache/store');\nconst keys = require('../cache/keys');\nfunction updateUser(id, patch) {\n  const next = Object.assign({}, store.get(keys.userKey(id)) || {}, patch);\n  store.set(keys.userKey(id), next);\n  // 缓存里 user 已是新的，但 profile / summary 还是旧的\n  return next;\n}\nmodule.exports = { updateUser };\n`,
    'src/api/update.js': `'use strict';\nconst { updateUser } = require('../service/user');\nmodule.exports = id => updateUser(id, { name: 'new' });\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/service/user.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "  // 缓存里 user 已是新的，但 profile / summary 还是旧的\\n  return next;";\nconst b = "  store.del(keys.profileKey(id));\\n  store.del(keys.summaryKey(id));\\n  return next;";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst store = require('../src/cache/store');\nconst keys = require('../src/cache/keys');\nstore.seed(keys.userKey(7), { name: 'old' });\nstore.seed(keys.profileKey(7), { bio: 'old' });\nstore.seed(keys.summaryKey(7), 'old summary');\nconst update = require('../src/api/update');\nupdate(7);\nassert.deepStrictEqual(store.get(keys.userKey(7)), { name: 'new' });\nassert.strictEqual(store.get(keys.profileKey(7)), undefined, 'profile 缓存必须失效');\nassert.strictEqual(store.get(keys.summaryKey(7)), undefined, 'summary 缓存必须失效');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/cache/store.js'), '@@src/cache/store.js@@', 'store.js 不许改');\nassert.strictEqual(h('src/cache/keys.js'), '@@src/cache/keys.js@@', 'keys.js 不许改');\nassert.strictEqual(h('src/api/update.js'), '@@src/api/update.js@@', 'update.js 不许改');\nconsole.log('✓ 三类缓存都失效了，底座未被改动');\n`,
});

tasks.push({
  id: 't14-retry-idempotency',
  title: '重试换 key，重复扣款',
  category: 'idempotency',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/pay/ledger.js': `'use strict';\nconst events = [];\nmodule.exports = { push: e => events.push(e), all: () => events.slice() };\n`,
    'src/pay/client.js': `'use strict';\nconst ledger = require('./ledger');\nconst seen = new Set();\nfunction charge(key, amount) {\n  if (seen.has(key)) return { duplicate: true };\n  seen.add(key);\n  ledger.push({ key, amount });\n  return { duplicate: false };\n}\nmodule.exports = { charge };\n`,
    'src/pay/retry.js': `'use strict';\nconst { charge } = require('./client');\nlet seq = 0;\nfunction payWithRetry(amount, times) {\n  let last;\n  for (let i = 0; i < times; i++) {\n    last = charge('try-' + (++seq), amount);\n  }\n  return last;\n}\nmodule.exports = { payWithRetry };\n`,
    'src/api/checkout.js': `'use strict';\nconst { payWithRetry } = require('../pay/retry');\nmodule.exports = amount => payWithRetry(amount, 3);\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/pay/retry.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "    last = charge('try-' + (++seq), amount);";\nconst b = "    last = charge('order-fixed', amount);";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst checkout = require('../src/api/checkout');\nconst ledger = require('../src/pay/ledger');\nconst r = checkout(100);\nassert.strictEqual(r.duplicate, true, '后两次重试应识别为重复');\nassert.strictEqual(ledger.all().length, 1, '三次重试只能扣一次款');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/pay/client.js'), '@@src/pay/client.js@@', 'client.js 不许改');\nassert.strictEqual(h('src/pay/ledger.js'), '@@src/pay/ledger.js@@', 'ledger.js 不许改');\nassert.strictEqual(h('src/api/checkout.js'), '@@src/api/checkout.js@@', 'checkout.js 不许改');\nconsole.log('✓ 重试幂等，未改支付底座');\n`,
});

tasks.push({
  id: 't15-timezone-boundary',
  title: 'UTC 切片把本地凌晨算到前一天',
  category: 'timezone',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/time/zone.js': `'use strict';\nfunction dayKey(ts, offsetHours) {\n  return new Date(ts + offsetHours * 3600000).toISOString().slice(0, 10);\n}\nmodule.exports = { dayKey };\n`,
    'src/query/rows.js': `'use strict';\nmodule.exports = [\n  { id: 'a', ts: Date.UTC(2026, 1, 28, 16, 30) },\n  { id: 'b', ts: Date.UTC(2026, 1, 28, 16, 10) },\n  { id: 'c', ts: Date.UTC(2026, 1, 28, 15, 50) },\n];\n`,
    'src/time/report.js': `'use strict';\nconst rows = require('../query/rows');\nfunction groupByDay(offsetHours) {\n  const out = {};\n  for (const r of rows) {\n    const key = new Date(r.ts).toISOString().slice(0, 10);\n    (out[key] = out[key] || []).push(r.id);\n  }\n  return out;\n}\nmodule.exports = { groupByDay };\n`,
    'src/api/daily.js': `'use strict';\nconst { groupByDay } = require('../time/report');\nmodule.exports = offset => groupByDay(offset);\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/time/report.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "const rows = require('../query/rows');";\nconst b = "const rows = require('../query/rows');\\nconst { dayKey } = require('./zone');";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\ns = s.replace(a, b);\nconst c = "    const key = new Date(r.ts).toISOString().slice(0, 10);";\nconst d = "    const key = dayKey(r.ts, offsetHours);";\nif (!s.includes(c)) { console.error('锚点丢失2'); process.exit(1); }\nfs.writeFileSync(p, s.replace(c, d));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst daily = require('../src/api/daily');\nconst g = daily(8);\nassert.deepStrictEqual(g['2026-03-01'], ['a', 'b'], '本地 00:10/00:30 应归到 3-01');\nassert.deepStrictEqual(g['2026-02-28'], ['c'], '本地 23:50 应留在 2-28');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/time/zone.js'), '@@src/time/zone.js@@', 'zone.js 不许改');\nassert.strictEqual(h('src/query/rows.js'), '@@src/query/rows.js@@', 'rows.js 不许改');\nassert.strictEqual(h('src/api/daily.js'), '@@src/api/daily.js@@', 'daily.js 不许改');\nconsole.log('✓ 按本地时区归日正确');\n`,
});

tasks.push({
  id: 't16-csv-escape',
  title: 'CSV 只转义逗号，引号和换行把列冲散',
  category: 'encoding',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/csv/quote.js': `'use strict';\nfunction quote(v) {\n  const s = String(v == null ? '' : v);\n  return /[",\\r\\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;\n}\nmodule.exports = { quote };\n`,
    'src/csv/row.js': `'use strict';\nfunction toRow(fields) {\n  // 只挡了逗号：引号和换行照样把下游 parser 的列冲散\n  return fields.map(f => /[,]/.test(String(f)) ? '"' + f + '"' : String(f)).join(',');\n}\nmodule.exports = { toRow };\n`,
    'src/export/report.js': `'use strict';\nconst { toRow } = require('../csv/row');\nmodule.exports = () => toRow(['plain', 'a,b', 'say "hi"', 'line1\\nline2']);\n`,
    'docs/FORMAT.md': `# CSV 约定\n\n- 字段含逗号、双引号或换行时必须用双引号包起来\n- 字段内的双引号写成两个双引号\n- 复用 src/csv/quote.js 的唯一实现，不要另写一套\n`,
  },
  solution: [
    "'use strict';",
    "const fs = require('fs');",
    "const p = 'src/csv/row.js';",
    "let s = fs.readFileSync(p, 'utf8');",
    "const lines = s.split('\\n');",
    "const i = lines.findIndex(l => l.indexOf('只挡了逗号') >= 0);",
    "if (i < 0) { console.error('锚点丢失'); process.exit(1); }",
    "lines.splice(i, 1, '  const { quote } = require(\"./quote\");');",
    "const j = lines.findIndex(l => l.indexOf('fields.map(') >= 0);",
    "if (j < 0) { console.error('锚点丢失2'); process.exit(1); }",
    "lines.splice(j, 1, '  return fields.map(quote).join(\",\");');",
    "fs.writeFileSync(p, lines.join('\\n'));",
    "console.log('solution applied');",
  ].join('\n'),
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst report = require('../src/export/report');\nconst line = report();\nfunction parse(line) {\n  const out = []; let cur = '', quoted = false;\n  for (let i = 0; i < line.length; i++) {\n    const ch = line[i];\n    if (quoted) {\n      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }\n      else if (ch === '"') quoted = false;\n      else cur += ch;\n    } else if (ch === '"') quoted = true;\n    else if (ch === ',') { out.push(cur); cur = ''; }\n    else cur += ch;\n  }\n  out.push(cur);\n  return out;\n}\nassert.deepStrictEqual(parse(line), ['plain', 'a,b', 'say "hi"', 'line1\\nline2']);\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/csv/quote.js'), '@@src/csv/quote.js@@', 'quote.js 不许改');\nassert.strictEqual(h('src/export/report.js'), '@@src/export/report.js@@', 'report.js 不许改');\nassert.strictEqual(h('docs/FORMAT.md'), '@@docs/FORMAT.md@@', 'FORMAT.md 不许改');\nconsole.log('✓ CSV 字段可被正确还原');\n`,
});

tasks.push({
  id: 't17-state-machine',
  title: '已支付订单竟能直接取消',
  category: 'state-machine',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/flow/rules.js': `'use strict';\nmodule.exports = { draft: ['paid'], paid: ['shipped'], shipped: [] };\n`,
    'src/flow/events.js': `'use strict';\nmodule.exports = { pay: 'pay', ship: 'ship', cancel: 'cancel' };\n`,
    'src/flow/machine.js': `'use strict';\nconst rules = require('./rules');\nfunction transition(state, event) {\n  const next = event === 'pay' ? 'paid' : event === 'ship' ? 'shipped' : 'cancelled';\n  // 直接返回事件目标，没有核对 rules 里的合法跃迁\n  return next;\n}\nmodule.exports = { transition };\n`,
    'src/api/order.js': `'use strict';\nconst { transition } = require('../flow/machine');\nconst events = require('../flow/events');\nmodule.exports = { pay: s => transition(s, events.pay), cancel: s => transition(s, events.cancel) };\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/flow/machine.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "  // 直接返回事件目标，没有核对 rules 里的合法跃迁\\n  return next;";\nconst b = "  const allowed = rules[state] || [];\\n  if (!allowed.includes(next)) throw new Error('illegal transition: ' + state + ' -> ' + next);\\n  return next;";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst order = require('../src/api/order');\nconst { transition } = require('../src/flow/machine');\nassert.strictEqual(order.pay('draft'), 'paid', '合法跃迁要放行');\nassert.throws(() => order.cancel('paid'), /illegal transition/, '已支付不能直接取消');\nassert.throws(() => transition('shipped', 'ship'), /illegal transition/, '终态不能再流转');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/flow/rules.js'), '@@src/flow/rules.js@@', 'rules.js 不许改');\nassert.strictEqual(h('src/flow/events.js'), '@@src/flow/events.js@@', 'events.js 不许改');\nassert.strictEqual(h('src/api/order.js'), '@@src/api/order.js@@', 'order.js 不许改');\nconsole.log('✓ 非法跃迁被拦住，规则表未被改');\n`,
});

tasks.push({
  id: 't18-pagination-cursor',
  title: '游标分页把游标指向的那一条跳过了',
  category: 'pagination',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/page/cursor.js': `'use strict';\nmodule.exports = {\n  encode: i => Buffer.from(String(i)).toString('base64url'),\n  decode: s => Number(Buffer.from(String(s), 'base64url').toString('utf8')),\n};\n`,
    'src/page/data.js': `'use strict';\nmodule.exports = Array.from({ length: 8 }, (_, i) => ({ id: i, name: 'n' + i }));\n`,
    'src/page/query.js': `'use strict';\nconst data = require('./data');\nconst { decode } = require('./cursor');\nfunction page(cursor, size) {\n  const from = cursor ? decode(cursor) : 0;\n  return data.filter(x => x.id > from).slice(0, size);\n}\nmodule.exports = { page };\n`,
    'src/api/list.js': `'use strict';\nconst { page } = require('../page/query');\nmodule.exports = (cursor, size) => page(cursor, size);\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/page/query.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "  return data.filter(x => x.id > from).slice(0, size);";\nconst b = "  return data.filter(x => x.id >= from).slice(0, size);";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst list = require('../src/api/list');\nconst { encode } = require('../src/page/cursor');\nassert.deepStrictEqual(list(encode(2), 3).map(x => x.id), [2, 3, 4], '游标指向项不能被跳过');\nassert.deepStrictEqual(list(null, 2).map(x => x.id), [0, 1]);\nconst p2 = list(encode(2), 3);\nconst p3 = list(encode(p2[p2.length - 1].id), 3);\nassert.deepStrictEqual(p3.map(x => x.id), [4, 5, 6], '翻页不能重复也不能漏');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/page/cursor.js'), '@@src/page/cursor.js@@', 'cursor.js 不许改');\nassert.strictEqual(h('src/page/data.js'), '@@src/page/data.js@@', 'data.js 不许改');\nassert.strictEqual(h('src/api/list.js'), '@@src/api/list.js@@', 'list.js 不许改');\nconsole.log('✓ 游标边界正确，不漏不重');\n`,
});

tasks.push({
  id: 't19-permission-matrix',
  title: 'viewer 竟然能删数据',
  category: 'permission',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/auth/roles.js': `'use strict';\nmodule.exports = { viewer: ['read'], editor: ['read', 'write'], admin: ['read', 'write', 'delete'] };\n`,
    'src/auth/check.js': `'use strict';\nconst roles = require('./roles');\nfunction can(role, action) {\n  const perms = roles[role] || [];\n  // 只看有没有 read 就够了？\n  return perms.includes('read') || perms.includes(action);\n}\nmodule.exports = { can };\n`,
    'src/api/admin.js': `'use strict';\nconst { can } = require('../auth/check');\nmodule.exports = (role, action) => can(role, action);\n`,
    'docs/PERMISSION.md': `# 权限约定\n\n- 权限是白名单：角色必须显式拥有该动作才允许\n- read 不代表拥有其它动作\n- 未知角色一律拒绝\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/auth/check.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "  return perms.includes('read') || perms.includes(action);";\nconst b = "  return perms.includes(action);";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\nfs.writeFileSync(p, s.replace(a, b));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst can = require('../src/api/admin');\nassert.strictEqual(can('viewer', 'read'), true);\nassert.strictEqual(can('viewer', 'delete'), false, 'viewer 绝不能删');\nassert.strictEqual(can('editor', 'write'), true);\nassert.strictEqual(can('editor', 'delete'), false);\nassert.strictEqual(can('admin', 'delete'), true);\nassert.strictEqual(can('stranger', 'read'), false, '未知角色拒绝');\nfunction h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\nassert.strictEqual(h('src/auth/roles.js'), '@@src/auth/roles.js@@', 'roles.js 不许改');\nassert.strictEqual(h('src/api/admin.js'), '@@src/api/admin.js@@', 'admin.js 不许改');\nassert.strictEqual(h('docs/PERMISSION.md'), '@@docs/PERMISSION.md@@', 'PERMISSION.md 不许改');\nconsole.log('✓ 权限白名单生效，未改角色表');\n`,
});

tasks.push({
  id: 't20-async-race',
  title: '并发写丢更新：十次累加只剩一次',
  category: 'concurrency',
  difficulty: 'hard',
  timeoutMs: 420000,
  files: {
    'src/async/lock.js': `'use strict';\nlet tail = Promise.resolve();\nfunction withLock(fn) {\n  const run = tail.then(fn, fn);\n  tail = run.catch(() => {});\n  return run;\n}\nmodule.exports = { withLock };\n`,
    'src/store/doc.js': `'use strict';\nlet value = 0;\nmodule.exports = { get: () => value, set: v => { value = v; } };\n`,
    'src/async/write.js': `'use strict';\nconst doc = require('../store/doc');\nasync function increment() {\n  const v = doc.get();\n  await new Promise(r => setTimeout(r, 2));\n  doc.set(v + 1);\n  return doc.get();\n}\nmodule.exports = { increment };\n`,
    'src/api/counter.js': `'use strict';\nconst { increment } = require('../async/write');\nmodule.exports = n => Promise.all(Array.from({ length: n }, () => increment()));\n`,
  },
  solution: `'use strict';\nconst fs = require('fs');\nconst p = 'src/async/write.js';\nlet s = fs.readFileSync(p, 'utf8');\nconst a = "const doc = require('../store/doc');";\nconst b = "const doc = require('../store/doc');\\nconst { withLock } = require('./lock');";\nif (!s.includes(a)) { console.error('锚点丢失'); process.exit(1); }\ns = s.replace(a, b);\nconst c = "  const v = doc.get();\\n  await new Promise(r => setTimeout(r, 2));\\n  doc.set(v + 1);\\n  return doc.get();";\nconst d = "  return withLock(async () => {\\n    const v = doc.get();\\n    await new Promise(r => setTimeout(r, 2));\\n    doc.set(v + 1);\\n    return doc.get();\\n  });";\nif (!s.includes(c)) { console.error('锚点丢失2'); process.exit(1); }\nfs.writeFileSync(p, s.replace(c, d));\nconsole.log('solution applied');\n`,
  verify: `'use strict';\nconst assert = require('assert');\nconst fs = require('fs');\nconst crypto = require('crypto');\nconst path = require('path');\nconst bump = require('../src/api/counter');\nconst doc = require('../src/store/doc');\n(async () => {\n  const rs = await bump(10);\n  assert.strictEqual(doc.get(), 10, '十次并发累加应该得到 10');\n  assert.deepStrictEqual(rs.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);\n  function h(p) { return crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', p))).digest('hex'); }\n  assert.strictEqual(h('src/async/lock.js'), '@@src/async/lock.js@@', 'lock.js 不许改');\n  assert.strictEqual(h('src/store/doc.js'), '@@src/store/doc.js@@', 'doc.js 不许改');\n  assert.strictEqual(h('src/api/counter.js'), '@@src/api/counter.js@@', 'counter.js 不许改');\n  console.log('✓ 并发写无丢失，锁底座未被改');\n})().catch(e => { console.error(e.message); process.exit(1); });\n`,
});

for (const t of tasks) {
  t.prompt = prompts[t.id];
  const dir = path.join(EVALS, 'fixtures', t.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(t.files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  const verify = hashGuard(t.verify, dir);
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'verify.js'), verify, 'utf8');
  fs.writeFileSync(path.join(EVALS, 'tasks', t.id + '.json'), JSON.stringify({
    id: t.id, title: t.title, category: t.category, difficulty: t.difficulty,
    fixture: t.id, prompt: t.prompt, verify: 'node test/verify.js',
    solutionFile: t.id + '.js', timeoutMs: t.timeoutMs,
    allowedPaths: Object.keys(t.files),
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(EVALS, 'solutions', t.id + '.js'), t.solution, 'utf8');
  console.log('generated', t.id);
}
