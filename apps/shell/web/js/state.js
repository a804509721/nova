/* ===== 集中式全局状态 ===== */
export const state = {
  ws: null,
  running: false,
  cur: null,             // 当前单人回话气泡
  asstBuf: '',           // 单人流式缓冲
  flushedEl: null,       // 上一段刚 flush 的气泡：下一段若接同一句话就复用它
  flushedText: '',       // 该气泡 flush 时的正文，用来判断句子有没有说完
  runSeg: 0,             // 本轮已渲染的正文段数：>0 时新段落接上文，不重复头像/名字
  currentModel: null,
  models: [],
  currentConv: null,
  msgSeq: 0,             // 当前会话消息渲染序号（删除定位用，与后端存储 index 一致）
  convs: [],
  notifs: [],
  notifSwitch: true,
  curGroupAgents: null,  // 当前会话绑定的群聊 agent
  curGroupRounds: 2,
  curOrchestrate: false,  // 编排模式开关
  groupMode: false,      // 当前会话是否为群聊模式（顶栏显示群聊标记）
  thinkingEl: null,
  modelCfg: [],
  apprCfg: { enabled:false, requireConfirm:true, dangerousKeywords:[] },
  modalCloseCb: null,
  skills: [],            // Nova 自维护通用指令
  hermesSkills: [],      // Hermes 原生技能
  pendingSkill: null,    // 待提交的 Hermes skill id
  skillPickerOpen: false,
  spGroups: [],
  pendingImages: [],     // 待发送图片：[{ dataUrl, name, w, h }]
  pendingVideos: [],     // 待发送视频：[{ url, name }]（已上传到服务器后得到的 URL）
  pendingFiles: [],      // 待发送任意文件：[{ file, name, size }]（文本直接注入，其余上传取路径）
  approvalId: null,
  rcTimer: null,
  lastPongAt: Date.now(),
  seqByConv: {},         // convId -> 已收到的最大 seq（断线重放水位）
  replayEpoch: null,     // 服务端重放缓冲的进程 epoch，变了就重置水位
  reconnecting: false,   // 断线重连中：此时不把「连接中断」当成任务失败
  resumeTimer: null,     // 补发超时降级计时器
  multiMode: false,
  openBubbles: {},       // 多 agent 讨论：按 agent 分流气泡
  runningTasks: [],      // 运行中任务看板：[{convId, model, type, prompt, elapsed}]
  runLogs: [],           // 当前会话运行过程（落盘回放缓存）
  tasks: [],             // 后台任务列表
  schedules: [],         // 定时任务
  lastAgentPrompt: '',   // 最近一次 agent 任务的 prompt（失败重试条复用）
  pendingQueue: (()=>{try{return JSON.parse(localStorage.getItem('nova_pq')||'[]')}catch{return []}})(),
};

/* DOM 引用缓存（main.js 初始化时填充） */
export let els = {};
export function bindEls(){
  els = {
    msgs:document.getElementById('msgs'), dot:document.getElementById('dot'), stat:document.getElementById('stat'), input:document.getElementById('q'), send:document.getElementById('send'), connbar:document.getElementById('connbar'),
    sheet:document.getElementById('sheet'), sheetBody:document.getElementById('sheetBody'), modelSel:document.getElementById('modelSel'), selSec:document.getElementById('selSec'),
    selName:document.getElementById('selName'), selGrp:document.getElementById('selGrp'), convList:document.getElementById('convList'), newConv:document.getElementById('newConv'),
    groupBar:document.getElementById('groupBar'), groupAvatars:document.getElementById('groupAvatars'), groupBarSub:document.getElementById('groupBarSub'),
    notifBadge:document.getElementById('notifBadge'), notifBody:document.getElementById('notifBody'), notifPanel:document.getElementById('notifPanel'),
    btnRunning:document.getElementById('btnRunning'), runBadge:document.getElementById('runBadge'),
    fileHead:document.getElementById('fileHead'), fileList:document.getElementById('fileList'),
    projName:document.getElementById('projName'), projMenu:document.getElementById('projMenu'), projList:document.getElementById('projList'),
    taskList:document.getElementById('taskList'), attachInput:document.getElementById('attachInput'), attachBtn:document.getElementById('attachBtn'), imgPreview:document.getElementById('imgPreview'),
    vidPreview:document.getElementById('vidPreview'),
    memInput:document.getElementById('memInput'), memAdd:document.getElementById('memAdd'), memList:document.getElementById('memList'),
    gSearch:document.getElementById('gSearch'), gSearchBtn:document.getElementById('gSearchBtn'), searchList:document.getElementById('searchList'),    settingsMenuView:document.getElementById('settingsMenuView'), settingsMenu:document.getElementById('settingsMenu'), settingsPage:document.getElementById('settingsPage'),
    modal:document.getElementById('modal'), modalTitle:document.getElementById('modalTitle'), modalBody:document.getElementById('modalBody'), modalFoot:document.getElementById('modalFoot'), modalClose:document.getElementById('modalClose'),
    appsGrid:document.getElementById('appsGrid'), appFrame:document.getElementById('appFrame'), appFrameBack:document.getElementById('appFrameBack'), appFrameTitle:document.getElementById('appFrameTitle'), appFrameOpen:document.getElementById('appFrameOpen'), appFrameHost:document.getElementById('appFrameHost'),
  };
}

// 供非 module 的增强层（shell-enhance.js）读取当前会话 id，不覆盖任何既有导出
if (typeof window !== 'undefined') window.__novaState = state;
