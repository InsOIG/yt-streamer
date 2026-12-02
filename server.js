const express = require('express');
const { spawn, execFile } = require('child_process');
const fs = require('fs');

const PORT = process.env.PORT || 10000;
const PASS = process.env.ADMIN_PASSWORD;
if (!PASS) { console.error('ADMIN_PASSWORD env var is required'); process.exit(1); }

// Default: H.264 + AAC so ffmpeg can copy streams (free tier CPU is far too small to re-encode)
const FORMAT = process.env.YTDLP_FORMAT ||
  'bv*[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/b[ext=mp4]/b';

let cookieArgs = [];
if (process.env.COOKIES_TXT) {
  fs.writeFileSync('/tmp/cookies.txt', process.env.COOKIES_TXT);
  cookieArgs = ['--cookies', '/tmp/cookies.txt'];
}

const state = { running: false, source: '', dest: '', loop: true, startedAt: null, restarts: 0, logs: [] };
let proc = null;

const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const isDirect = u => /\.(mp4|mov|mkv|webm|flv)(\?|$)/i.test(u);
let cachedFor = null;
async function downloadFile(url) {
  const out = '/tmp/source.mp4';
  if (cachedFor === url && fs.existsSync(out)) return out;
  log('downloading source file...');
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error('download failed: HTTP ' + r.status);
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(out));
  cachedFor = url;
  log('download complete');
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  console.log(line);
  state.logs.push(line);
  if (state.logs.length > 200) state.logs.shift();
}

function resolveUrls(source) {
  return new Promise((resolve, reject) => {
    const args = ['-g', '-f', FORMAT, '--no-playlist', '--js-runtimes', 'node', ...cookieArgs, source];
    execFile('yt-dlp', args, { timeout: 60000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error('yt-dlp: ' + (stderr || err.message).trim().split('\n').pop()));
      const urls = stdout.trim().split('\n').filter(Boolean);
      urls.length ? resolve(urls) : reject(new Error('yt-dlp returned no URLs'));
    });
  });
}

async function runOnce() {
  const args = ['-hide_banner', '-loglevel', 'warning', '-re'];
  if (isDirect(state.source)) {
    const file = await downloadFile(state.source);
    if (state.loop) args.push('-stream_loop', '-1'); // seamless loop, no restart
    args.push('-i', file);
  } else {
    const urls = await resolveUrls(state.source);
    urls.forEach(u => args.push('-i', u));
    if (urls.length === 2) args.push('-map', '0:v:0', '-map', '1:a:0');
  }
  args.push('-c', 'copy', '-f', 'flv', state.dest);
  log('ffmpeg started');
  proc = spawn('ffmpeg', args);
  proc.stderr.on('data', d => d.toString().trim().split('\n').forEach(l => log('ffmpeg: ' + l.replace(state.dest, '***'))));
  await new Promise(res => proc.on('close', code => { log('ffmpeg exited (' + code + ')'); res(); }));
  proc = null;
}

async function supervisor() {
  while (state.running) {
    const t0 = Date.now();
    try { await runOnce(); } catch (e) { log('error: ' + e.message); }
    if (!state.running) break;
    if (!state.loop) { state.running = false; log('finished'); break; }
    state.restarts++;
    await sleep(Date.now() - t0 < 15000 ? 30000 : 3000); // back off if failing fast
  }
}

function start(source, dest, loop) {
  if (state.running) return;
  Object.assign(state, { running: true, source, dest, loop, startedAt: Date.now(), restarts: 0 });
  log('stream started');
  supervisor();
}
function stop() {
  state.running = false;
  if (proc) proc.kill('SIGTERM');
  log('stream stopped');
}

const app = express();
app.use(express.json());
app.get('/health', (req, res) => res.send('ok')); // unauthenticated, for pingers

app.use((req, res, next) => {
  const [, p] = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString().split(/:(.*)/s);
  if (p === PASS) return next();
  res.set('WWW-Authenticate', 'Basic realm="streamer"').status(401).send('Auth required');
});
app.use(express.static('public'));

app.get('/api/status', (req, res) => res.json({ ...state, dest: state.dest ? state.dest.replace(/\/[^/]*$/, '/***') : '' }));
app.post('/api/start', (req, res) => {
  const { source, dest, loop } = req.body || {};
  if (!/^https?:\/\//.test(source || '') || !/^rtmps?:\/\//.test(dest || '')) return res.status(400).json({ error: 'Need a valid YouTube URL and rtmp(s):// destination' });
  start(source, dest, loop !== false);
  res.json({ ok: true });
});
app.post('/api/stop', (req, res) => { stop(); res.json({ ok: true }); });

app.listen(PORT, () => {
  console.log('listening on ' + PORT);
  if (process.env.AUTO_START === 'true' && process.env.SOURCE_URL && process.env.RTMP_URL)
    start(process.env.SOURCE_URL, process.env.RTMP_URL, true); // resumes after Render restarts
  // keep the free instance from spinning down
  if (process.env.RENDER_EXTERNAL_URL)
    setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60 * 1000);
});
process.on('SIGTERM', () => { stop(); process.exit(0); });
