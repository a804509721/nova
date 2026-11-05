// ============================================================
// Nova — 技能 / 审批服务
// 1) 扫描 ~/.hermes/skills 下的原生技能（SKILL.md frontmatter）
// 2) 读写自定义快捷指令 skills.json 与审批配置 approvals.json
// 依赖注入：factory({ config, utils }) → skillService
// ============================================================
const fs = require('fs');
const path = require('path');

module.exports = function createSkillService({ config, utils }) {
  const { readJson, writeJson } = utils;

  // 解析 SKILL.md 的 YAML frontmatter（name / description / category）
  function parseFrontmatter(content) {
    const m = content.match(/^---\s*\n([\s\S]*?)\n---/);
    if (!m) return {};
    const fm = {};
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (kv) fm[kv[1]] = String(kv[2]).replace(/^['"]|['"]$/g, '').trim();
    }
    return fm;
  }

  // 递归遍历 ~/.hermes/skills，找出所有 SKILL.md
  function scanHermesSkills() {
    const out = [];
    const root = config.hermesSkillsDir;
    if (!fs.existsSync(root)) return out;
    (function walk(dir) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const de of entries) {
        const p = path.join(dir, de.name);
        if (de.isDirectory()) { walk(p); continue; }
        if (de.name !== 'SKILL.md') continue;
        try {
          const content = fs.readFileSync(p, 'utf8');
          const fm = parseFrontmatter(content);
          if (!fm.name) continue;
          const rel = path.relative(root, path.dirname(p));
          out.push({
            id: rel.split(path.sep).join('/'),
            cat: fm.category || fm.tags || fm.name,
            name: fm.name,
            desc: fm.description || '',
            content,
          });
        } catch {}
      }
    })(root);
    return out;
  }

  // 按 id 找 Hermes 技能（含完整 content，供注入 prompt）
  function findHermesSkill(id) {
    return scanHermesSkills().find(s => s.id === id) || null;
  }

  // ===== 自定义快捷指令 =====
  function listSkills() { return readJson(config.skillsFile, config.defaultSkills); }
  function saveSkills(list) { writeJson(config.skillsFile, list); }

  // ===== 审批配置 =====
  function getApprovals() { return readJson(config.approvalsFile, config.defaultApprovals); }
  function saveApprovals(cfg) { writeJson(config.approvalsFile, cfg); }

  return { parseFrontmatter, scanHermesSkills, findHermesSkill, listSkills, saveSkills, getApprovals, saveApprovals };
};