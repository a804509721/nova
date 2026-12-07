// ============================================================
// Nova — 长跑模式（longrun）调度器
//
// 让 agent 领一个目标后连续多轮自主运转：
//   每轮：带进度上下文调内核 → agent 干活 → 结束时调 task_report 工具
//   轮间：读取上报 → 自主 git commit → 报备写进会话 → 决定继续/暂停/收工
//
// 停止条件（防失控）：
//   - agent 自己报 done / blocked
//   - 达到 maxRounds 轮数上限（默认 20）
//   - 超过 maxMinutes 时限（默认 60）
//   - 连续 3 轮没有任何文件改动且简报雷同（鬼打墙熔断）
//   - 连续 2 轮任务失败
//   - 用户手动 stop
//
// blocked 不杀进程：agent 列出的问题写进会话等你回答，
// POST /api/longrun/answer 带着答案继续下一轮。
//
// 复用说明：每轮走现有 startRun 链路（delta/tool 事件照常流式推进会话），
// 报备作为 assistant 消息落库，前端零改动就能看进度。
// ============================================================
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

module.exports = function createLongrunService({ config, store, agents, utils, broadcastWs }) {
  const runs = new Map(); // convId -> run state
  const { safeSend } = utils;

  function workspaceDir() {
    const { current, projects } = store.listProjects();
    const cur = projects.find(p => p.id === current);
    if (!cur) return config.defaultProject;
    return path.join(config.defaultProject, cur.dir || cur.id);
  }

  function reportPath(ws) { return path.join(ws, '.nova', 'longrun', 'report.json'); }

  function readReport(ws) {
    try { return JSON.parse(fs.readFileSync(reportPath(ws), 'utf8')); }
    catch { return null; }
  }

  // 每轮开跑前清掉上一轮的 report。否则模型漏报时，调度器会把旧报告当本轮
  // 结果读，最坏情况旧 report.status=done 会让长跑提前收工——git log 里
  // 三次「本轮没有调用 task_report，未上报」就是这么来的。
  function clearReport(ws) {
    try { fs.rmSync(reportPath(ws), { force: true }); } catch {}
  }

  // 时间戳兜底：万一清理失败（只读目录等），靠 reported_at 再挡一道。
  // task_report.py 写的是秒精度，给 2 秒容差。
  function readFreshReport(ws, sinceMs) {
    const rep = readReport(ws);
    if (!rep) return null;
    const t = Date.parse(rep.reported_at || '');
    if (Number.isFinite(t) && t < sinceMs - 2000) return null;
    return rep;
  }

  // 模型没自觉上报时，调度器按本轮客观事实补一份，不让进度变黑盒。
  // status 固定 running：补录不能替模型说 done，否则会误收工；
  // 真失败由 rc / failStreak 那套熔断逻辑处理。
  function forceReport(ws, { rc, elapsed }) {
    const report = {
      status: 'running',
      summary: `（本轮未调用 task_report，调度器自动补录：rc=${rc}${elapsed === 'round-timeout' ? '，单轮超时已取消' : ''}）`,
      next: '',
      questions: [],
      reported_at: new Date().toISOString(),
      source: 'scheduler-fallback',
    };
    try {
      fs.mkdirSync(path.dirname(reportPath(ws)), { recursive: true });
      fs.writeFileSync(reportPath(ws), JSON.stringify(report, null, 2), 'utf8');
    } catch (e) {
      console.warn('[longrun] 强制上报写入失败:', e.message);
    }
    return report;
  }

  // ---- git：自主提交（每轮一次，只在工作区内操作）----
  function gitRun(ws, args) {
    const r = spawnSync('git', args, { cwd: ws, encoding: 'utf8', timeout: 30000, input: '' });
    return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  }

  function autoCommit(ws, run, roundNo, summary) {
    const inside = gitRun(ws, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.out !== 'true') return { committed: false, reason: '非 git 仓库' };
    gitRun(ws, ['add', '-A']);
    const st = gitRun(ws, ['status', '--porcelain']);
    if (!st.out) return { committed: false, reason: '本轮无文件改动' };
    const msg = `[longrun R${roundNo}] ` + String(summary || '').replace(/\n/g, ' ').slice(0, 72);
    const c = gitRun(ws, ['commit', '-m', msg]);
    if (c.code !== 0) return { committed: false, reason: 'commit 失败: ' + (c.err || c.out).slice(0, 120) };
    let pushed = false;
    if (run.push) {
      const p = gitRun(ws, ['push']);
      pushed = p.code === 0;
    }
    const hash = gitRun(ws, ['rev-parse', '--short', 'HEAD']).out;
    return { committed: true, hash, pushed, msg };
  }

  // ---- 代理 ws：拦截本轮 done 事件来判定轮次结束，其余全透传 ----
  function makeProxyWs(realWs, run, onDone) {
    return {
      get readyState() { return realWs.readyState; },
      send(str) {
        let m = null;
        try { m = JSON.parse(str); } catch {}
        if (m && m.type === 'done' && m.convId === run.convId) {
          if (onDone) { onDone(m); onDone = null; }
        }
        if (realWs.readyState === 1) { try { realWs.send(str); } catch {} }
      },
    };
  }

  function postReport(run, text) {
    store.appendMessage(run.convId, {
      role: 'assistant', content: text, at: Date.now(),
      model: 'longrun', mode: 'longrun', rc: 0,
    });
    if (run.ws && run.ws.readyState === 1) safeSend(run.ws, { type: 'assistant_flush', convId: run.convId });
  }

  function buildRoundPrompt(run) {
    const lines = [];
    lines.push(`【长跑模式 · 第 ${run.round} 轮】总目标：${run.goal}`);
    if (run.summaries.length) {
      lines.push('此前轮次进度：');
      run.summaries.slice(-6).forEach((s, i) => lines.push(`  R${s.round}: ${s.summary}`));
    }
    if (run.pendingQuestions.length && run.answers.length) {
      lines.push('你之前提出的问题已有人回答：');
      run.answers.forEach((a, i) => lines.push(`  Q: ${a.q}\n  A: ${a.a}`));
      run.answers = [];
    } else if (run.pendingQuestions.length) {
      lines.push(`你此前提出 ${run.pendingQuestions.length} 个问题还没有回答——先推进不依赖它们的部分，别空等。`);
    }
    lines.push(
      '本轮要求：',
      '1) 朝目标继续推进，不重复已完成的工作；',
      '2) 本轮结束时必须调用 task_report 工具，上报 status（running/blocked/done）、summary（本轮做了什么）、next（下轮计划）、questions（需要人拍板的问题，没有就空数组）；',
      '3) 改动保持在当前工作区内。'
    );
    return lines.join('\n');
  }

  function waitRound(run, prompt) {
    return new Promise(resolve => {
      let doneInfo = null;
      const proxy = makeProxyWs(run.ws, run, m => { doneInfo = m; });
      const handle = agents.startRun(proxy, run.mc, prompt, run.convId);
      // 并发锁拒绝：显式信号，轮次回退重试（不计失败）
      if (handle && handle.rejected) { resolve({ rc: -2, rejected: true }); return; }
      run.currentHandle = handle;
      // 单轮兜底超时：原来 15 分钟写死，注释还按「正常一轮 20~90s」估的。
      // 但「读源码→学→改内核→补测试→提交」这类重活一轮干满 15 分钟很正常，
      // 结果每轮都被当卡死 cancel、计失败，连着两轮直接熔断——是误判不是卡死。
      // 提到 30 分钟；仍受总时限 maxMinutes 约束（取剩余时间），不会跑飞。
      const remaining = run.deadline - Date.now();
      const guardMs = Math.max(Math.min(remaining - 1000, 30 * 60000), 60000);
      const guard = setTimeout(() => {
        if (!doneInfo) {
          try { handle.cancel && handle.cancel(); } catch {}
          resolve({ rc: -1, elapsed: 'round-timeout' });
        }
      }, guardMs);
      const poll = setInterval(() => {
        if (doneInfo) { clearTimeout(guard); clearInterval(poll); resolve({ rc: doneInfo.rc, elapsed: doneInfo.elapsed }); }
      }, 300);
      run.roundWaiters = { guard, poll };
    });
  }

  async function loop(run) {
    const ws = workspaceDir();
    try { fs.mkdirSync(path.join(ws, '.nova', 'longrun'), { recursive: true }); } catch {}
    run.state = 'running';
    postReport(run, `🚚 长跑启动：${run.goal}\n上限 ${run.maxRounds} 轮 / ${run.maxMinutes} 分钟，每轮自动 commit，进度实时报备在这里。`);

    while (!run.stopped) {
      // ---- 预算检查 ----
      if (run.round >= run.maxRounds) { finish(run, `已达轮数上限（${run.maxRounds} 轮），长跑收工。`); break; }
      if (Date.now() > run.deadline) { finish(run, `已达时限（${run.maxMinutes} 分钟），长跑收工。`); break; }

      run.round++;
      const t0 = Date.now();
      clearReport(ws);
      const { rc, elapsed, rejected } = await waitRound(run, buildRoundPrompt(run));
      if (run.stopped) break;

      // 被并发锁拒绝（上一条任务还在收尾）：不计失败，回退重试本轮
      if (rejected) {
        run.round--;
        run.rejectedStreak = (run.rejectedStreak || 0) + 1;
        if (run.rejectedStreak >= 5) { finish(run, '连续 5 次被会话并发锁拒绝，疑似有别的任务占着会话，长跑停机。'); break; }
        postReport(run, `⏳ 会话上一条任务还没结束，30 秒后重试本轮（第 ${run.rejectedStreak} 次）。`);
        await new Promise(r => setTimeout(r, 30000));
        continue;
      }
      run.rejectedStreak = 0;

      // ---- 读取上报：读不到就强制补录，绝不拿旧报告当本轮结果 ----
      const rep = readFreshReport(ws, t0) || forceReport(ws, { rc, elapsed });
      const summary = rep.summary;
      const status = rep.status;
      const dur = Math.round((Date.now() - t0) / 1000);

      // ---- 自主提交 ----
      const cm = autoCommit(ws, run, run.round, summary);

      // ---- 鬼打墙检测 ----
      const noChange = !cm.committed;
      const sameAsPrev = run.lastSummary === summary;
      run.idleStreak = noChange && sameAsPrev ? (run.idleStreak || 0) + 1 : 0;
      run.lastSummary = summary;
      run.failStreak = rc !== 0 ? (run.failStreak || 0) + 1 : 0;

      // ---- 报备 ----
      const lines = [`📋 **第 ${run.round} 轮报备**（${dur}s，rc=${rc}）`, `${summary}`];
      if (rep.source === 'scheduler-fallback') {
        lines.push('⚠️ 本轮模型未上报，已由调度器按客观事实补录（status 按 running 处理，不影响失败熔断）');
      }
      if (rc !== 0) lines.push(`⚠️ 本轮 rc=${rc}${elapsed === 'round-timeout' ? '（单轮超时，已强制取消）' : ''}`);
      if (rep && rep.next) lines.push(`下一步：${rep.next}`);
      if (cm.committed) lines.push(`✅ 已提交 \`${cm.hash}\`${cm.pushed ? ' 并推送' : ''}`);
      else lines.push(`⚪ 未提交（${cm.reason}）`);
      if (rep && rep.questions && rep.questions.length) {
        lines.push(`❓ 待人拍板：\n${rep.questions.map(q => '- ' + q).join('\n')}`);
        rep.questions.forEach(q => run.pendingQuestions.push(q));
      }
      postReport(run, lines.join('\n'));
      run.summaries.push({ round: run.round, summary });
      // 每轮实时推给前端：原来只落库不推送，用户不主动点铃铛就永远不知道长跑在干嘛
      const notif = store.addNotification('longrun', `长跑 R${run.round} · ${run.state === 'waiting' ? '待人拍板' : '进行中'}`, summary.slice(0, 120), run.convId);
      if (run.ws && run.ws.readyState === 1) safeSend(run.ws, { type: 'notify', notif });

      // ---- 终止判定 ----
      if (status === 'done') { finish(run, '🎯 agent 判定目标已达成，长跑收工。'); break; }
      if (status === 'blocked') {
        run.state = 'waiting';
        postReport(run, `⏸ 暂停等输入。用 /api/longrun/answer 提交答案后继续；也可以直接 stop 结束。`);
        // 等答案：轮询 answers 队列
        const answered = await new Promise(resolve => {
          const iv = setInterval(() => {
            if (run.stopped) { clearInterval(iv); resolve(null); }
            if (run.answers.length) { clearInterval(iv); resolve(run.answers[0]); }
            if (Date.now() > run.deadline) { clearInterval(iv); resolve(null); }
          }, 500);
        });
        if (run.stopped || !answered) { if (!run.stopped) finish(run, '等答案超时，长跑收工。'); break; }
        continue;
      }
      if (run.failStreak >= 2) { finish(run, '连续 2 轮任务失败，熔断停机，请查看会话排查。'); break; }
      if (run.idleStreak >= 3) { finish(run, '连续 3 轮无改动且简报雷同（疑似鬼打墙），熔断停机。'); break; }
      await new Promise(r => setTimeout(r, 800)); // 轮间喘口气
    }
  }

  function fusedFlag(ws) { return path.join(ws, '.nova', 'longrun', 'fused.flag'); }

  function finish(run, reason) {
    run.state = 'finished';
    run.finishedAt = Date.now();
    // 熔断停机要落一个标记：看门狗只查 running，熔断后 run 被移出列表，
    // 它看到空列表就每 20 分钟重启一次，直到当日上限——熔断等于没熔断。
    // 写标记让看门狗认得出「这是主动熔断，别再拉起来」。
    try {
      const flag = fusedFlag(workspaceDir());
      fs.mkdirSync(path.dirname(flag), { recursive: true });
      if (/熔断/.test(reason)) {
        fs.writeFileSync(flag, JSON.stringify({ at: Date.now(), reason }), 'utf8');
      } else {
        fs.rmSync(flag, { force: true }); // 正常收工清标记，下次能重启
      }
    } catch (e) { console.warn('[longrun] 熔断标记写入失败:', e.message); }
    postReport(run, `🏁 ${reason}`);
    const n = store.addNotification('longrun', '长跑结束', reason.slice(0, 30), run.convId);
    if (run.ws && run.ws.readyState === 1) safeSend(run.ws, { type: 'notify', notif: n });
    cleanupTimers(run);
    runs.delete(run.convId);
  }

  function cleanupTimers(run) {
    if (run.roundWaiters) { clearTimeout(run.roundWaiters.guard); clearInterval(run.roundWaiters.poll); }
  }

  // ---- 对外接口 ----
  function start({ convId, goal, mc, ws, maxRounds, maxMinutes, push }) {
    if (runs.has(convId)) return { ok: false, error: '该会话已有长跑在运行' };
    if (!goal || !String(goal).trim()) return { ok: false, error: '缺少 goal' };
    const run = {
      convId, goal: String(goal).trim(), mc, ws: ws || broadcastWs,
      round: 0, maxRounds: Math.min(+maxRounds || 20, 100),
      maxMinutes: Math.min(+maxMinutes || 60, 480),
      deadline: Date.now() + Math.min(+maxMinutes || 60, 480) * 60000,
      push: !!push, summaries: [], pendingQuestions: [], answers: [],
      stopped: false, state: 'starting', startedAt: Date.now(),
    };
    // 手动/看门狗重新启动：清掉上一次的熔断标记（正常收工已在 finish 清过，
    // 这里兜底，保证「熔断后被人有意重启」能干净开始）。
    try { fs.rmSync(fusedFlag(workspaceDir()), { force: true }); } catch {}
    runs.set(convId, run);
    loop(run).catch(e => {
      console.log('[longrun] loop ERROR:', e.message);
      finish(run, '长跑异常退出：' + e.message);
    });
    return { ok: true };
  }

  function stop(convId, reason) {
    const run = runs.get(convId);
    if (!run) return { ok: false, error: '没有在运行的长跑' };
    run.stopped = true;
    run.answers.push({ q: '__stop__', a: reason || '用户手动停止' }); // 唤醒 blocked 等待
    try { agents.stopTask ? agents.stopTask(convId) : (run.currentHandle && run.currentHandle.cancel && run.currentHandle.cancel()); } catch {}
    finish(run, reason || '用户手动停止。');
    return { ok: true };
  }

  function answer(convId, text) {
    const run = runs.get(convId);
    if (!run) return { ok: false, error: '没有在运行的长跑' };
    if (!run.pendingQuestions.length) return { ok: false, error: '当前没有待回答的问题' };
    run.answers.push({ q: run.pendingQuestions.join(' / '), a: String(text) });
    run.pendingQuestions = [];
    if (run.state === 'waiting') run.state = 'running'; // 唤醒
    return { ok: true };
  }

  function list() {
    return [...runs.values()].map(r => {
      const rep = readReport(workspaceDir());
      return {
        convId: r.convId, goal: r.goal, round: r.round, maxRounds: r.maxRounds,
        state: r.state, startedAt: r.startedAt, pendingQuestions: r.pendingQuestions.length,
        // 前端任务中心直接显示，不必翻会话才能看到进度
        summary: rep && rep.summary ? rep.summary : (r.summaries.length ? r.summaries[r.summaries.length - 1].summary : ''),
        next: rep && rep.next ? rep.next : '',
        status: rep && rep.status ? rep.status : '',
        elapsedSec: Math.round((Date.now() - r.startedAt) / 1000),
        stage: String(r.goal || '').match(/S\d+/g)?.slice(-1)[0] || '',
      };
    });
  }

  return { start, stop, answer, list };
};
