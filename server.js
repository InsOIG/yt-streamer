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
let gen = 0;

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

async function supervisor(myGen) {
  while (state.running && myGen === gen) {
    const t0 = Date.now();
    try { await runOnce(); } catch (e) { log('error: ' + e.message); }
    if (!state.running || myGen !== gen) break;
    if (!state.loop) { state.running = false; log('finished'); break; }
    state.restarts++;
    await sleep(Date.now() - t0 < 15000 ? 30000 : 3000); // back off if failing fast
  }
}

function start(source, dest, loop, byScheduler = false) {
  if (state.running) return;
  gen++;
  Object.assign(state, { running: true, source, dest, loop, byScheduler, startedAt: Date.now(), restarts: 0 });
  log('stream started' + (byScheduler ? ' (scheduled)' : ''));
  supervisor(gen);
}
function stop() {
  state.running = false;
  if (proc) proc.kill('SIGTERM');
  log('stream stopped');
}

// ---- Scheduler ----
// SCHEDULE="Mon 03:00-14:00; Mon 15:00-24:00; Tue-Sun 05:00-08:00; Tue-Sun 18:00-21:00"
// Day names: Mon..Sun, optional range (Tue-Sun). Times are 24h in TIMEZONE. Use 24:00 for end of day.
// A window cannot cross midnight: split it into two (e.g. Mon 15:00-24:00 and Tue 00:00-02:00).
const TZ = process.env.TIMEZONE || 'Asia/Kolkata';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const cap = s => s[0].toUpperCase() + s.slice(1).toLowerCase();
function parseSchedule(str) {
  const out = [];
  for (const part of (str || '').split(';').map(x => x.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z]{3})(?:-([A-Za-z]{3}))?\s+(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!m) throw new Error('Bad SCHEDULE entry: ' + part);
    const a = DAYS.indexOf(cap(m[1])), b = m[2] ? DAYS.indexOf(cap(m[2])) : a;
    const start = +m[3] * 60 + +m[4], end = +m[5] * 60 + +m[6];
    if (a < 0 || b < 0 || end <= start || end > 1440) throw new Error('Bad SCHEDULE entry: ' + part);
    const days = [];
    for (let d = a; ; d = (d + 1) % 7) { days.push(d); if (d === b) break; }
    out.push({ days, start, end, text: part });
  }
  return out;
}
function nowInTz(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => p.find(x => x.type === t).value;
  return { day: DAYS.indexOf(get('weekday')), min: +get('hour') * 60 + +get('minute') };
}
let windows = [];
try { windows = parseSchedule(process.env.SCHEDULE); } catch (e) { console.error(e.message); process.exit(1); }
const inWindow = date => { const n = nowInTz(date); return windows.some(w => w.days.includes(n.day) && n.min >= w.start && n.min < w.end); };

function tick() {
  if (!inWindow()) {
    state.suppressed = false;
    if (state.running && state.byScheduler) stop();
    return;
  }
  if (!state.running && !state.suppressed) start(process.env.SOURCE_URL, process.env.RTMP_URL, true, true);
}
// ---- end scheduler ----

const app = express();
app.use(express.json());
app.get('/health', (req, res) => res.send('ok')); // unauthenticated, for pingers

app.use((req, res, next) => {
  const [, p] = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString().split(/:(.*)/s);
  if (p === PASS) return next();
  res.set('WWW-Authenticate', 'Basic realm="streamer"').status(401).send('Auth required');
});
app.use(express.static('public'));

app.get('/api/status', (req, res) => res.json({ ...state, schedule: windows.length ? { tz: TZ, windows: windows.map(w => w.text), inWindow: inWindow() } : null, dest: state.dest ? state.dest.replace(/\/[^/]*$/, '/***') : '' }));
app.post('/api/start', (req, res) => {
  const { source, dest, loop } = req.body || {};
  if (!/^https?:\/\//.test(source || '') || !/^rtmps?:\/\//.test(dest || '')) return res.status(400).json({ error: 'Need a valid YouTube URL and rtmp(s):// destination' });
  start(source, dest, loop !== false);
  res.json({ ok: true });
});
app.post('/api/stop', (req, res) => {
  if (windows.length && inWindow()) state.suppressed = true; // manual stop holds until this window ends
  stop();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log('listening on ' + PORT);
  if (windows.length) {
    if (!process.env.SOURCE_URL || !process.env.RTMP_URL) console.error('SCHEDULE needs SOURCE_URL and RTMP_URL env vars');
    else { log('schedule active (' + TZ + '): ' + windows.map(w => w.text).join(' | ')); tick(); setInterval(tick, 30000); }
  } else if (process.env.AUTO_START === 'true' && process.env.SOURCE_URL && process.env.RTMP_URL)
    start(process.env.SOURCE_URL, process.env.RTMP_URL, true); // resumes after Render restarts
  // keep the free instance from spinning down
  if (process.env.RENDER_EXTERNAL_URL)
    setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60 * 1000);
});
process.on('SIGTERM', () => { stop(); process.exit(0); });
