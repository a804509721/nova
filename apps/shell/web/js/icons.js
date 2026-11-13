/* ===== Nova 图标库（线性风格，24×24，统一 stroke） =====
   为什么单独一个文件：全站原本图标一半内联 SVG、一半 emoji（🔊 ⧉ ✕ 📝），
   emoji 在不同系统字体下形态/大小/基线全不一样，深色浅色都不受控。
   这里统一成一套 1.7px 线宽的图标，颜色跟随 currentColor，字号跟随父级。
   用法：icon('copy') / icon('read','tc-ix') —— 第二个参数是额外 class。
   工具类图标走 toolIcon(工具名)，映射不到就回退到通用执行图标。 */

const P = {
  /* ── 通用动作 ─────────────────────────────── */
  copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5.5 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v.5"/>',
  volume: '<path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path d="M18.4 6.3a8 8 0 0 1 0 11.4"/>',
  mute: '<path d="M11 5 6.5 9H3v6h3.5L11 19z"/><path d="m16 9.5 5 5m0-5-5 5"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M5 12h13m0 0-5.5-5.5M18 12l-5.5 5.5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  trash: '<path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l.9 12.2A2 2 0 0 0 9.4 21h5.2a2 2 0 0 0 2-1.8L17.5 7"/>',

  /* ── 导航 / 视图 ──────────────────────────── */
  chat: '<path d="M21 14.5A3.5 3.5 0 0 1 17.5 18H8l-5 3V6.5A3.5 3.5 0 0 1 6.5 3h11A3.5 3.5 0 0 1 21 6.5z"/>',
  tasks: '<rect x="3" y="4" width="7" height="7" rx="2"/><rect x="14" y="4" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><path d="M14.5 17.5h7M18 14v7"/>',
  files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  skills: '<path d="M12 3.2 14.4 9l5.9.5-4.5 3.8 1.4 5.7L12 16.1 6.8 19l1.4-5.7L3.7 9.5 9.6 9z"/>',
  mcp: '<path d="M9 2.5v4.6M15 2.5v4.6M6.2 7h11.6v2.6a5.8 5.8 0 0 1-11.6 0z"/><path d="M12 15.4V21"/>',
  apps: '<rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><path d="M17.2 13.5v7.5M13.5 17.2H21"/>',
  settings: '<circle cx="12" cy="12" r="3.1"/><path d="M19.4 14.6a1.5 1.5 0 0 0 .3 1.7l.1.1a1.8 1.8 0 1 1-2.6 2.6l-.1-.1a1.5 1.5 0 0 0-1.7-.3 1.5 1.5 0 0 0-.9 1.4v.2a1.8 1.8 0 1 1-3.6 0v-.1a1.5 1.5 0 0 0-1-1.4 1.5 1.5 0 0 0-1.7.3l-.1.1a1.8 1.8 0 1 1-2.6-2.6l.1-.1a1.5 1.5 0 0 0 .3-1.7 1.5 1.5 0 0 0-1.4-.9h-.2a1.8 1.8 0 1 1 0-3.6h.1a1.5 1.5 0 0 0 1.4-1 1.5 1.5 0 0 0-.3-1.7l-.1-.1a1.8 1.8 0 1 1 2.6-2.6l.1.1a1.5 1.5 0 0 0 1.7.3h.1a1.5 1.5 0 0 0 .9-1.4v-.2a1.8 1.8 0 1 1 3.6 0v.1a1.5 1.5 0 0 0 .9 1.4 1.5 1.5 0 0 0 1.7-.3l.1-.1a1.8 1.8 0 1 1 2.6 2.6l-.1.1a1.5 1.5 0 0 0-.3 1.7v.1a1.5 1.5 0 0 0 1.4.9h.2a1.8 1.8 0 1 1 0 3.6h-.1a1.5 1.5 0 0 0-1.4.9z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  terminal: '<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m6.5 9 3 3-3 3M13 15h4.5"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16M7 9.5h4M7 13.5h4"/>',
  moon: '<path d="M20.5 14.8A8.6 8.6 0 0 1 9.2 3.5a8.6 8.6 0 1 0 11.3 11.3z"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.4M12 19.6V22M4.2 4.2l1.7 1.7M18.1 18.1l1.7 1.7M2 12h2.4M19.6 12H22M4.2 19.8l1.7-1.7M18.1 5.9l1.7-1.7"/>',
  bell: '<path d="M18 8.5a6 6 0 0 0-12 0c0 6.5-2.5 8.5-2.5 8.5h17S18 15 18 8.5"/><path d="M13.7 20.5a2 2 0 0 1-3.4 0"/>',
  zap: '<path d="M13 2.5 4 14h6l-1.5 7.5L20 10h-6z"/>',
  sparkle: '<path d="M12 3.5 13.9 9l5.6 1.4-4.5 3.6 1 5.7-4-2.9-4 2.9 1-5.7L5.5 10.4 11.1 9z"/>',

  /* ── 工具语义 ─────────────────────────────── */
  read: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H18a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6.5A1.5 1.5 0 0 1 5 19.5z"/><path d="M8.5 7.5h7M8.5 11.5h7M8.5 15.5h4"/>',
  write: '<path d="M4 20h4.2L20 8.2a2.3 2.3 0 0 0-3.3-3.3L5 16.7z"/><path d="m14.8 6.6 3.3 3.3"/>',
  edit: '<path d="M12 20h8"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  run: '<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m6.5 9.5 3 2.5-3 2.5M13 15h4.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3.2 12h17.6M12 3a15.5 15.5 0 0 1 0 18M12 3a15.5 15.5 0 0 0 0 18"/>',
  git: '<circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="8" r="2.4"/><path d="M6 8.4v7.2M18 10.4c0 4-4 3.1-7.2 4.6"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="m4 17 5-4.5 4 3.5 3-2.5 4 3.5"/>',
  cursor: '<path d="m5 3 6.5 17 2.4-6.6L20.5 11z"/>',
  plan: '<path d="M8 6h12M8 12h12M8 18h7"/><path d="M3.5 6h1M3.5 12h1M3.5 18h1"/>',
  network: '<circle cx="12" cy="5" r="2.3"/><circle cx="5" cy="18.5" r="2.3"/><circle cx="19" cy="18.5" r="2.3"/><path d="M12 7.3v4.2m0 0L6.6 16.6M12 11.5l5.4 5.1"/>',
  memory: '<path d="M12 4.5a3.2 3.2 0 0 0-3.2 3.1A3 3 0 0 0 7 13.4V16a3 3 0 0 0 5 2.2 3 3 0 0 0 5-2.2v-2.6a3 3 0 0 0-1.8-5.8A3.2 3.2 0 0 0 12 4.5z"/><path d="M12 8v10"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.2V12l3.2 2"/>',
  user: '<circle cx="12" cy="8" r="3.8"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  report: '<path d="M5 3.5h9L19 8.5v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M14 3.5v5h5M8 13h7M8 17h5"/>',
  tool: '<path d="M14.5 6.2a4 4 0 0 0 5.3 5.3l-8 8a2.6 2.6 0 1 1-3.6-3.6l8-8z"/><path d="m6 3 1.2 2.8L10 7 7.2 8.2 6 11 4.8 8.2 2 7l2.8-1.2z"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
  loader: '<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5"/>',
};

/** 生成一个图标。name 见上方 P；找不到时返回一个小圆点，避免 <svg> 空。 */
export function icon(name, cls) {
  const body = P[name] || P.dot;
  return `<svg class="ix${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/** 工具名 → 图标名。内核工具清单见 kernel/nova_kernel/tools/*.py 的 name()。 */
const TOOL_MAP = {
  read_file: 'read',
  write_file: 'write',
  patch_file: 'edit',
  list_directory: 'folder',
  search_files: 'search',
  chat_search: 'search',
  terminal: 'run',
  process: 'run',
  ssh_exec: 'run',
  web_fetch: 'globe',
  web_search: 'globe',
  extract_urls: 'globe',
  git: 'git',
  screenshot: 'image',
  view_image: 'image',
  ui_action: 'cursor',
  update_plan: 'plan',
  delegate_task: 'network',
  delegate_batch: 'network',
  remember: 'memory',
  checkpoint: 'clock',
  rollback: 'clock',
  ask_user: 'user',
  task_report: 'report',
  load_tools: 'tool',
};

/** 工具名 → 图标名。全名优先，其次按子串模糊匹配（write_file / fs_write 都能落到 write）。 */
function lookupIcon(tool) {
  const key = String(tool || '').toLowerCase();
  if (TOOL_MAP[key]) return TOOL_MAP[key];
  const hit = Object.keys(TOOL_MAP).find((k) => key.includes(k));
  return hit ? TOOL_MAP[hit] : 'tool';
}

export function toolIcon(tool) {
  return icon(lookupIcon(tool));
}

/** 工具所属大类，用来给图标底色（CSS 取 .tc-kind-xxx） */
export function toolKind(tool) {
  const name = lookupIcon(tool);
  if (name === 'read' || name === 'folder' || name === 'search') return 'read';
  if (name === 'write' || name === 'edit') return 'write';
  if (name === 'run') return 'run';
  if (name === 'globe' || name === 'git' || name === 'network') return 'net';
  return 'other';
}
