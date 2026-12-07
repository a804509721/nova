// 长跑轮次上报：模型漏报时调度器必须强制补录，且绝不能拿上一轮的旧报告
// 当本轮结果。历史故障：git log 里三次「本轮没有调用 task_report，未上报」，
// 旧 report.status=done 时甚至会让长跑提前收工。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const createLongrunService = require('../apps/shell/plugins/longrun/longrun-service');

function makeEnv(ws, onRound) {
  const messages = [];
  const notifications = [];
  const config = { defaultProject: ws };
  const store = {
    listProjects: () => ({ current: 'p', projects: [{ id: 'p', dir: '.' }] }),
    appendMessage: (_convId, msg) => messages.push(msg),
    addNotification: (_type, title) => { notifications.push(title); return {}; },
  };
  const agents = {
    startRun(proxy, _mc, _prompt, convId) {
      setTimeout(() => {
        if (onRound) onRound(ws);
        try { proxy.send(JSON.stringify({ type: 'done', convId, rc: 0, elapsed: '1s' })); } catch {}
      }, 30);
      return { cancel() {} };
    },
    stopTask() {},
  };
  const utils = { safeSend() {} };
  const svc = createLongrunService({ config, store, agents, utils, broadcastWs: null });
  return { svc, messages, notifications };
}

function waitFinish(svc, convId, ms = 5000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (!svc.list().some(r => r.convId === convId)) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('长跑未结束'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

function readReport(ws) {
  return JSON.parse(fs.readFileSync(path.join(ws, '.nova', 'longrun', 'report.json'), 'utf8'));
}

function staleDoneReport(ws) {
  const dir = path.join(ws, '.nova', 'longrun');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
    status: 'done', summary: '上一轮残留的完成报告', next: '', questions: [],
    reported_at: new Date(Date.now() - 600000).toISOString(),
  }), 'utf8');
}

test('模型漏报：清掉旧报告并强制补录 running，不误判 done', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-longrun-'));
  staleDoneReport(ws);
  const { svc, notifications } = makeEnv(ws);
  assert.equal(svc.start({ convId: 'c1', goal: '测试补录', maxRounds: 1, maxMinutes: 1 }).ok, true);
  await waitFinish(svc, 'c1');

  const rep = readReport(ws);
  assert.equal(rep.source, 'scheduler-fallback');
  assert.equal(rep.status, 'running');
  assert.match(rep.summary, /rc=0/);
  assert.ok(!notifications.some(t => /目标已达成/.test(t)), '旧 done 报告不能触发提前收工');
});

test('模型正常上报：保留模型的 status 与 summary', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-longrun-'));
  const onRound = () => {
    const dir = path.join(ws, '.nova', 'longrun');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
      status: 'done', summary: '本轮模型自己上报的总结', next: '', questions: [],
      reported_at: new Date().toISOString(),
    }), 'utf8');
  };
  const { svc } = makeEnv(ws, onRound);
  assert.equal(svc.start({ convId: 'c2', goal: '测试模型上报', maxRounds: 1, maxMinutes: 1 }).ok, true);
  await waitFinish(svc, 'c2');

  const rep = readReport(ws);
  assert.equal(rep.source, undefined);
  assert.equal(rep.status, 'done');
  assert.equal(rep.summary, '本轮模型自己上报的总结');
});
