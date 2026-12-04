'use strict';
/**
 * 完成度校验门（Completion Gate）
 * ============================================================
 * 背景：外壳已经掌握了本次 run 的全部真值——改了几个文件、跑过哪些工具、
 * 退出码是多少。但这些真值此前只用于「展示给用户看」，没有一处参与
 * 「这次任务算不算完成」的判定。于是模型输出「修改已应用 + 测试通过 ✓」
 * 时，系统无法反驳，哪怕工作区一个字节都没动。
 *
 * 这个模块只做一件事：把「模型的声称」与「系统的事实」对照，找出矛盾。
 * 它不是正确性证明——没矛盾不等于做对了；有矛盾则一定没做到。
 *
 * 判据（按优先级）：
 *   1. 用户主动停止 / 进程本身失败 → 跳过（不重复判罚）
 *   2. 拿不到 git 快照 → unverifiable（无法取证，不冤枉也不背书）
 *   3. 声称改了文件，但工作区零改动 → contradiction（本次要拦的那个洞）
 *   4. 声称测试通过，但本次一次命令都没跑 → contradiction
 *   5. 写了文件但落盘零改动 → no_evidence + 告警（可能是写回原内容）
 *   6. 确有其事（有改动）→ verified
 *   7. 既没声称也没改动（纯问答）→ no_evidence，静默放行
 *
 * 纯函数、无 IO、无依赖：便于单测，也便于以后挪到内核侧复用。
 */

// 取证范围：完成度校验必须盯「内核实际能写到的根」，否则会误判。
// 开启 NOVA_ALLOW_OUTSIDE_WORKSPACE 后，内核能写整个仓库（apps/、kernel/…），
// 但校验器如果还只盯 workspace/，就会把真实落盘看成「零改动」——
// 这正是线上反复报 no-file-change、逼模型陷入自证死循环的根因。
function pickCheckDir(o) {
  const opt = o || {};
  return opt.allowOutside && opt.rootDir ? opt.rootDir : opt.workspaceDir;
}

// 内部文件：检查点快照、凭据等，不算作「本次任务的改动」。
// 路径可能是工作区内的 .nova/...，也可能是仓库根下的 apps/shell/.nova/...，
// 所以匹配任意层级的 .nova/ 目录段，而非仅开头的那一段。
function isInternalPath(rel) {
  return /(^|[\\/])\.nova[\\/]/.test(String(rel || ''));
}

// 会写文件的工具（成功调用却没产生改动时值得怀疑）
const FILE_WRITE_TOOL_RE = /^(write_file|edit_file|multi_edit|apply_patch|patch_file|create_file|delete_file|move_file|copy_file|rename_file|notebook_edit)$/i;
// 能跑命令的工具（"测试通过"必须有它的痕迹）
const SHELL_TOOL_RE = /^(terminal|shell|bash|powershell|pwsh|run_command|process|execute_command)$/i;

// 「我改了」——只认完成态的表述，避免把「需要修改吗」误判成声称。
const CLAIM_EDIT_RE = new RegExp([
  '(已|已经|成功|完成)(经)?(修改|改成|改动|更改|改好|修复|修好|修正|应用|写入|创建|删除|更新|替换|重构|落地|生效)',
  '(修改|修复|改动|重构|实现)(已|已经|完成|好了|完毕)',
  '(改|修|做)好了',
  '\\b(fixed|applied|implemented|patched|refactored)\\b',
].join('|'), 'i');

// 「测试通过」——必须紧邻测试字样，避免把普通 ✓ 当成结论。
const CLAIM_TEST_RE = new RegExp([
  '(测试|用例|单测|tests?)\\s*(全部|均|都)?\\s*(通过|passed|pass|绿灯)',
  '全部(测试)?通过',
  '所有测试',
  '\\b\\d+\\s*(个)?\\s*(测试|tests?)\\s*(通过|passed)',
  '\\b(all\\s+tests?\\s+pass|tests?\\s+passed)\\b',
  '✓\\s*(测试|passed|通过)',
].join('|'), 'i');

function classifyTool(name) {
  const n = String(name || '').trim().split(/[\s(]/)[0];
  if (FILE_WRITE_TOOL_RE.test(n)) return 'write';
  if (SHELL_TOOL_RE.test(n)) return 'shell';
  return 'other';
}

/**
 * @param {object} input
 * @param {number} input.rc              执行器退出码
 * @param {boolean} input.stopped        用户是否主动停止
 * @param {string} input.text            本次 run 的助手输出全文
 * @param {boolean} input.hasGit         是否有可用的 git 快照（无快照＝无法取证）
 * @param {number} input.changedFiles    projectDiff 算出的真实改动文件数
 * @param {number} input.fileWriteCalls  本次成功调用文件写入类工具的次序
 * @param {number} input.shellCalls      本次调用 shell 类工具的次数
 * @param {boolean} input.prevTurnHadChanges 上一轮是否真的改过文件（判据 7b 用）
 * @param {boolean} input.prevTurnHadShell   上一轮是否真的跑过终端命令（判据 4 用）
 * @returns {{verdict:string, ok:boolean, code:string, reason:string, message:string}}
 */
function verifyCompletion(input) {
  const o = input || {};
  const rc = Number(o.rc || 0);
  const stopped = !!o.stopped;
  const text = String(o.text || '');
  const hasGit = !!o.hasGit;
  const changedFiles = Number(o.changedFiles || 0);
  const fileWriteCalls = Number(o.fileWriteCalls || 0);
  const shellCalls = Number(o.shellCalls || 0);
  const prevTurnHadChanges = !!o.prevTurnHadChanges;
  const prevTurnHadShell = !!o.prevTurnHadShell;

  const pass = (verdict, code, reason, message) =>
    ({ verdict, ok: true, code, reason, message: message || '' });
  const fail = (verdict, code, reason, message) =>
    ({ verdict, ok: false, code, reason, message });

  // 1. 用户主动停止或进程已失败：不重复判罚
  if (stopped) return pass('skipped', 'stopped', '用户主动停止');
  if (rc !== 0) return pass('skipped', 'rc-nonzero', '执行器已返回失败 rc=' + rc);

  // 2. 拿不到快照：不冤枉，但也不背书
  if (!hasGit) {
    return pass('unverifiable', 'no-git',
      '工作区不是 git 仓库，无法取得改动证据',
      '⚠ 本目录不是 git 仓库，无法核对「说改了」与「真改了」，本次未做完成度校验。');
  }

  const claimsEdit = CLAIM_EDIT_RE.test(text);
  const claimsTest = CLAIM_TEST_RE.test(text);

  // 3. 声称改了文件，工作区零改动 —— 这就是 t04 那个洞。
  // 关键前提：本次必须真的调用过写文件工具（fileWriteCalls > 0）。
  // 否则「已上线 / 已生效 / 已修改」很可能是在续接上下文中汇报上一轮的成果
  // （典型：用户问「好了吗」，模型复述之前已完成的改动），本次本就无需落盘。
  // 没有写动作就判 no-file-change，会把正常的确认类问答冤枉成失败——
  // 2026-11-17 线上「嗯 好了吗」→ 复述 catchup-plan.html 已上线 → 被误判，即此例。
  if (claimsEdit && changedFiles === 0 && fileWriteCalls > 0) {
    return fail('contradiction', 'no-file-change',
      '声称已修改/已应用，但工作区零改动（changed=0）',
      '✗ 未通过完成度校验：回答里声称「已修改 / 已应用」，但本次运行工作区**没有任何文件变化**。'
      + '（模型可能只读了文件就宣布完成，或编造了修改与测试结果。请重发任务并要求它真正落盘。）');
  }

  // 4. 声称测试通过，但一次命令都没跑。
  // 跨轮误判修复：测试真在上一轮跑完、用户一句话把「复述结果」切成新一轮时，
  // 本轮 shellCalls=0，但上一轮有真实终端调用——这时结论有来源，不该拦。
  // 只认「紧邻的上一轮」跑过命令，避免陈年旧命令给任意空口声称背书。
  if (claimsTest && shellCalls === 0 && !prevTurnHadShell) {
    return fail('contradiction', 'no-test-run',
      '声称测试通过，但本次未执行任何命令',
      '✗ 未通过完成度校验：回答里声称「测试通过」，但本次运行**没有执行过任何命令**，'
      + '这个结论没有来源。（请要求它真跑一次测试并贴出退出码。）');
  }

  // 5. 写了文件却没落盘：可能是写回原内容，不算失败但要留痕
  if (fileWriteCalls > 0 && changedFiles === 0) {
    return pass('no_evidence', 'write-no-diff',
      '调用过写文件工具，但工作区零改动',
      '⚠ 本次调用过写文件工具，但工作区没有产生任何变化（可能写回原内容）。');
  }

  // 6. 有真实改动
  if (changedFiles > 0) return pass('verified', 'changed', '工作区有 ' + changedFiles + ' 个文件的变化');

  // 7b. 声称改了，但本轮一次写入工具都没调，且上一轮有真实改动 —— 洞。
  // 典型：模型在续接上下文里把上一轮的成果复述成「已改好」，本轮其实什么都没做。
  // 只有当上一轮确有改动时才判失败：纯确认类问答（上一轮也无改动）仍走 chat-only 放行，
  // 避免重演 2026-11-17「嗯 好了吗」被误判的事故。
  if (claimsEdit && changedFiles === 0 && fileWriteCalls === 0 && prevTurnHadChanges) {
    return fail('contradiction', 'claimed-no-action',
      '声称已修改，但本轮零写入动作（上一轮有改动，疑似复述旧成果）',
      '✗ 未通过完成度校验：回答里声称「已修改 / 已应用」，但本次运行**一次写文件工具都没调用**，'
      + '工作区也没有新变化。上一轮确有改动，本轮很可能只是在复述旧成果。'
      + '（请要求它说明本轮到底做了什么，或重发明确指令。）');
  }

  // 7. 纯问答：既没声称改动也没改动
  return pass('no_evidence', 'chat-only', '未声称改动，工作区未变化');
}

module.exports = { verifyCompletion, classifyTool, pickCheckDir, isInternalPath };
