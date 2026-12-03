// Shrinks uploaded WAV/AIFF masters to FLAC on the files volume (lossless, about half the size).
// Runs in the background, one file at a time. If ffmpeg is missing, files are simply kept as uploaded.
const { spawn, spawnSync } = require('child_process');
const fsp = require('fs/promises');
const logger = require('../logger');

let hasFfmpeg = null;
function ffmpegReady() {
  if (hasFfmpeg === null) {
    try { hasFfmpeg = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0; } catch (_) { hasFfmpeg = false; }
    if (!hasFfmpeg) logger.warn('ffmpeg not found: WAV files are kept as uploaded');
  }
  return hasFfmpeg;
}

const RAW = /^audio\/(wav|x-wav|wave|vnd\.wave|aiff|x-aiff)$/;
const canShrink = (mime) => RAW.test(String(mime || ''));

function sampleFmt(src) {
  try {
    const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_fmt', '-of', 'csv=p=0', src], { timeout: 20000 });
    return String(r.stdout || '').trim();
  } catch (_) { return ''; }
}
function run(src, dst) {
  return new Promise((resolve, reject) => {
    // 16-bit and 24-bit stay bit-for-bit identical. 32-bit masters (float or int) become 24-bit, the standard delivery format.
    const fmt = sampleFmt(src);
    const depth = /^s16/.test(fmt) ? [] : ['-sample_fmt', 's32', '-bits_per_raw_sample', '24'];
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0:a:0', '-c:a', 'flac',
      '-compression_level', '5', ...depth, '-f', 'flac', dst]);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-300) || 'ffmpeg ' + code))));
  });
}

function makeCompressor(store) {
  const queue = [];
  let busy = false;
  async function work() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const id = queue.shift();
      try {
        const f = await store.fileRow(id);
        if (!f || !f.on_disk || f.parts < 0 || !canShrink(f.mime)) continue;
        const src = store.diskPath(id), tmp = src + '.flac.tmp';
        await run(src, tmp);
        const st = await fsp.stat(tmp);
        if (!st.size || st.size >= f.size) { await fsp.unlink(tmp).catch(() => {}); await store.markFile(id, { mime: f.mime, size: f.size, shrunk: true }); continue; }
        await fsp.rename(tmp, src);
        await store.markFile(id, { mime: 'audio/flac', size: st.size, shrunk: true });
        logger.info('Track compressed', { id, from: f.size, to: st.size });
      } catch (e) {
        logger.warn('Track compression failed, kept the original', { id, error: e.message });
        await fsp.unlink(store.diskPath(id) + '.flac.tmp').catch(() => {});
        await store.markFile(id, { shrunk: true }).catch(() => {});
      }
    }
    busy = false;
  }
  return {
    add(id, mime) { if (canShrink(mime) && ffmpegReady()) { queue.push(id); work(); } },
    // Catch up on WAVs saved before compression existed.
    async backlog() {
      if (!ffmpegReady()) return 0;
      const ids = await store.unshrunk();
      ids.forEach((id) => queue.push(id));
      work();
      return ids.length;
    },
  };
}

module.exports = { makeCompressor, canShrink };
