// ============================================================
// Nova — 会议记录（#6 的落盘半边）
//
// 说清楚能做什么：录音/转录文本能存、能按会议检索、能拼成纪要素材。
// 不能做什么：实时语音识别与"进会议机器人"需要 STT/实时语音凭据，
// 本模块不含那部分，调用 /api/meetings/transcribe 会明确返回 501 + 需要什么。
// ============================================================
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_SEGMENT = 8000;

function createMeetings({ dataDir, now = () => Date.now() }) {
  const root = path.join(dataDir, 'meetings');

  function fileOf(id) {
    const safe = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safe) throw new Error('id 不合法');
    return path.join(root, safe + '.json');
  }

  function write(m) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(fileOf(m.id), JSON.stringify(m, null, 2), { mode: 0o600 });
    try { fs.chmodSync(fileOf(m.id), 0o600); } catch {}
  }

  function create({ title, convId, startedAt }) {
    const m = {
      id: crypto.randomBytes(5).toString('hex'),
      title: String(title || '未命名会议').slice(0, 120),
      convId: convId || null,
      startedAt: startedAt || now(),
      createdAt: now(),
      segments: [],            // { at, speaker, text }
      audioUrl: null,          // 录音地址（/uploads/...）
    };
    write(m);
    return m;
  }

  function get(id) {
    try { return JSON.parse(fs.readFileSync(fileOf(id), 'utf8')); } catch { return null; }
  }

  function addSegment(id, { speaker, text, at }) {
    const m = get(id);
    if (!m) throw new Error('会议不存在');
    const t = String(text || '').trim();
    if (!t) throw new Error('内容为空');
    m.segments.push({
      at: at || now(),
      speaker: String(speaker || '').slice(0, 40) || null,
      text: t.slice(0, MAX_SEGMENT),
    });
    write(m);
    return m;
  }

  function attachAudio(id, url) {
    const m = get(id);
    if (!m) throw new Error('会议不存在');
    m.audioUrl = String(url || '').slice(0, 500) || null;
    write(m);
    return m;
  }

  function list(limit = 50) {
    let names = [];
    try { names = fs.readdirSync(root).filter(n => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(root, n), 'utf8'));
        out.push({
          id: m.id, title: m.title, convId: m.convId, startedAt: m.startedAt,
          segments: m.segments.length, chars: m.segments.reduce((a, s) => a + s.text.length, 0),
          hasAudio: !!m.audioUrl,
        });
      } catch {}
    }
    return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, limit);
  }

  // 纪要素材：把片段拼成带时间戳的纯文本，供模型总结（不调模型，只备料）
  function transcript(id) {
    const m = get(id);
    if (!m) return null;
    return {
      id: m.id, title: m.title,
      text: m.segments.map(s =>
        '[' + new Date(s.at).toISOString().slice(11, 19) + ']' + (s.speaker ? ' ' + s.speaker + ':' : '') + ' ' + s.text
      ).join('\n'),
      segments: m.segments.length,
    };
  }

  return { create, get, list, addSegment, attachAudio, transcript, remove: (id) => {
    try { fs.unlinkSync(fileOf(id)); return { ok: true }; } catch { return { ok: false, error: '会议不存在' }; }
  } };
}

module.exports = { createMeetings, MAX_SEGMENT };
