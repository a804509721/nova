// ============================================================
// Nova — TTS 语音合成服务
// 后端用 edge-tts（微软免费 TTS，中文音色，无需 key）生成 mp3，
// 前端 <audio> 播放。不依赖 WebView 的 speechSynthesis。
// ============================================================
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');

// 可用中文音色（Microsoft Azure，免费）
const VOICES = {
  'xiaoxiao': 'zh-CN-XiaoxiaoNeural',   // 晓晓（女，推荐）
  'yunxi': 'zh-CN-YunxiNeural',         // 云希（男）
  'yunjian': 'zh-CN-YunjianNeural',     // 云健（男）
  'xiaoyi': 'zh-CN-XiaoyiNeural',       // 晓伊（女）
  'default': 'zh-CN-XiaoxiaoNeural',
};

// 简单内存缓存：text+voice -> Buffer，避免重复生成
const cache = new Map();
const CACHE_MAX = 200;

// 通过 edge-tts CLI 生成（容器内已安装 edge-tts）
function synthesizeViaCli(text, voiceName) {
  return new Promise((resolve, reject) => {
    const tmpFile = path.join(os.tmpdir(), 'nova-tts-' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.mp3');
    const args = ['--voice', voiceName, '--text', text, '--write-media', tmpFile];
    execFile('edge-tts', args, { timeout: 25000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error('edge-tts: ' + (stderr || err.message).slice(0, 200)));
        return;
      }
      const fs = require('fs');
      fs.readFile(tmpFile, (rerr, data) => {
        fs.unlink(tmpFile, () => {});
        if (rerr) { reject(new Error('edge-tts read: ' + rerr.message)); return; }
        if (!data || !data.length) { reject(new Error('edge-tts empty')); return; }
        resolve({ buffer: data, format: 'mp3' });
      });
    });
  });
}

/**
 * 合成语音
 * @param {string} text 要朗读的文本
 * @param {string} [voice] 音色 key（xiaoxiao/yunxi/yunjian/xiaoyi），默认晓晓
 * @returns {Promise<{buffer:Buffer, format:string}>}
 */
async function synthesize(text, voice) {
  const t = String(text || '').trim();
  if (!t) return Promise.reject(new Error('no text'));
  const voiceName = VOICES[voice] || VOICES.default;
  const cacheKey = voiceName + '::' + t.slice(0, 500);
  if (cache.has(cacheKey)) {
    const hit = cache.get(cacheKey);
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return hit;
  }
  const result = await synthesizeViaCli(t, voiceName);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, result);
  return result;
}

module.exports = { synthesize };