/**
 * 设置页的公共零件。
 *
 * 目录约定（settings.js 已 1000+ 行，别再往里塞页面）：
 *   views/settings.js           —— 路由 + 尚未迁移的页面（历史包袱）
 *   views/settings/<page>.js    —— 一个页面一个文件，导出 <page>PageHTML / bind<Page>Page
 *
 * 迁移方式：把函数原样搬走、从 settings.js 删掉、在顶部 import 回来，
 * 对外行为一行不变。**不要顺手改逻辑**——那会让"搬家"和"改功能"混在一次提交里，
 * 出问题分不清是谁的锅。
 */
import { esc } from '../../utils.js';

/** 设置子页统一的标题栏（返回箭头 + 页名）。 */
export function pageHead(title){
  return '<div class="setback"><button class="backbtn" onclick="showSettingsMenu()">‹</button>'
    + '<h3 style="display:inline;margin-left:8px;font-size:16px">' + esc(title) + '</h3></div>';
}
