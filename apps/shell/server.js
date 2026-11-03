// 知行 (Zhixing) — 入口薄层
// 业务逻辑已拆分为 src/ 多模块（config/utils/models/skills/llm/planner/agent/http/ws）
// 本文件仅负责引导应用，保持 docker-compose 的 `node /app/server.js` 入口不变
require('./src/index.js');