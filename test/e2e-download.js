const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const electron = require('electron');

function bundledFfmpegCanRemux() {
  const bin = require('ffmpeg-static');
  const ts = path.join(os.tmpdir(), 'm3u8-probe.ts');
  const mp4 = path.join(os.tmpdir(), 'm3u8-probe.mp4');
  try {
    execFileSync('/usr/bin/ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=10', '-t', '0.3', '-c:v', 'libx264', '-preset', 'ultrafast', '-f', 'mpegts', ts], { stdio: 'ignore' });
    execFileSync(bin, ['-y', '-i', ts, '-c', 'copy', '-f', 'mp4', mp4], { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(res.statusCode + ' ' + data.slice(0, 200)));
          return;
        }
        resolve(data);
      });
    });
    req.on('error', reject);
  });
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.next = 1;
    this.pending = new Map();
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    };
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }
  send(method, params) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(fn, arg) {
    const expression = `(() => { const __arg = ${JSON.stringify(arg == null ? null : arg)}; return (${fn})(__arg); })()`;
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
      throw new Error(description || JSON.stringify(result.exceptionDetails));
    }
    return result.result ? result.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch (error) {}
  }
}

function readVideos() {
  const app = document.querySelector('#app') && document.querySelector('#app').__vue__;
  if (!app) return null;
  return {
    version: app.version,
    videos: app.allVideos.map(video => ({
      id: video.id,
      status: video.status,
      state: video.state,
      taskName: video.taskName,
      isLiving: !!video.isLiving,
      segment_downloaded: video.segment_downloaded,
      segment_total: video.segment_total
    })),
    buttons: Array.from(document.querySelectorAll('input.StartStop')).map(el => ({
      id: el.getAttribute('data'),
      value: el.value,
      disabled: !!el.disabled
    }))
  };
}

function addTask(arg) {
  const { ipcRenderer } = require('electron');
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ timeout: true }), 20000);
    ipcRenderer.once('task-add-reply', (event, data) => {
      clearTimeout(timer);
      resolve(data);
    });
    ipcRenderer.send('task-add', {
      url: arg.url,
      headers: '',
      myKeyIV: '',
      taskName: arg.taskName,
      taskIsDelTs: false,
      url_prefix: ''
    });
  });
}

function addBatch(arg) {
  const { ipcRenderer } = require('electron');
  ipcRenderer.send('task-add-muti', {
    m3u8_urls: arg.urls,
    headers: '',
    taskIsDelTs: false,
    myKeyIV: '',
    taskName: ''
  });
  return true;
}

function clickButton(arg) {
  const el = Array.from(document.querySelectorAll('input.StartStop')).find(node => node.getAttribute('data') == String(arg.id));
  if (!el) return { ok: false, reason: 'missing' };
  const info = { ok: !el.disabled, value: el.value, disabled: !!el.disabled };
  if (!el.disabled) el.click();
  return info;
}

function ipcToggle(arg) {
  require('electron').ipcRenderer.send('StartOrStop', String(arg.id));
  return true;
}

function burstToggle(arg) {
  const { ipcRenderer } = require('electron');
  for (let i = 0; i < arg.count; i++) ipcRenderer.send('StartOrStop', String(arg.id));
  return arg.count;
}

function refreshList() {
  const { ipcRenderer } = require('electron');
  return new Promise(resolve => {
    ipcRenderer.once('get-all-videos-reply', (event, data) => {
      resolve((data || []).map(video => ({
        id: video.id,
        status: video.status,
        state: video.state,
        taskName: video.taskName
      })));
    });
    ipcRenderer.send('get-all-videos');
  });
}

async function waitFor(fn, timeout, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await fn();
    if (last) return last;
    await sleep(200);
  }
  throw new Error(label + ' last=' + JSON.stringify(last));
}

function named(videos, taskName) {
  return (videos || []).filter(video => video.taskName === taskName);
}

function buttonFor(ui, id) {
  return (ui.buttons || []).find(button => String(button.id) === String(id));
}

function countBegins(logText, id) {
  const needle = 'task-run-begin ' + id + ' ';
  return logText.split(needle).length - 1;
}

async function launchApp(userData, debugPort) {
  const child = spawn(electron, ['.'], {
    cwd: root,
    env: Object.assign({}, process.env, {
      M3U8_E2E: '1',
      M3U8_USER_DATA: userData,
      M3U8_REMOTE_DEBUG_PORT: String(debugPort)
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logPath = path.join(userData, 'electron-stdio.log');
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    if (child.exitCode != null) {
      throw new Error('electron exited early ' + child.exitCode + ' log=' + fs.readFileSync(logPath, 'utf8').slice(-2000));
    }
    try {
      const list = JSON.parse(await httpGet('http://127.0.0.1:' + debugPort + '/json/list'));
      page = list.find(target => target.type === 'page' && target.webSocketDebuggerUrl && /start\.html/.test(target.url || ''));
    } catch (error) {}
    if (!page) await sleep(250);
  }
  if (!page) {
    throw new Error('debugger page not found, log=' + fs.readFileSync(logPath, 'utf8').slice(-2000));
  }
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.open();
  await waitFor(async () => {
    const ui = await cdp.evaluate(readVideos);
    return ui && ui.version ? ui : null;
  }, 15000, 'vue app');
  return { child, cdp, logPath };
}

async function stopApp(session) {
  if (!session) return;
  try { session.cdp.close(); } catch (error) {}
  if (session.child && session.child.exitCode == null) {
    session.child.kill('SIGKILL');
    await new Promise(resolve => session.child.once('exit', resolve));
  }
}

async function main() {
  if (!bundledFfmpegCanRemux()) {
    process.env.M3U8_FFMPEG = '/usr/bin/ffmpeg';
    console.log('bundled ffmpeg cannot remux mpegts here, using /usr/bin/ffmpeg');
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-e2e-'));
  const mediaDir = path.join(work, 'media');
  const saveDir = path.join(work, 'save');
  const userData = path.join(work, 'userData');
  fs.mkdirSync(mediaDir);
  fs.mkdirSync(saveDir);
  fs.mkdirSync(userData);
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ SaveVideoDir: saveDir }));
  fs.writeFileSync(path.join(userData, 'config_videos.json'), '[]');
  console.log('work', work);

  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=8000',
    '-t', '12', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-g', '15', '-c:a', 'aac', '-b:a', '32k',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(mediaDir, 'seg-%03d.ts'),
    path.join(mediaDir, 'index.m3u8')
  ], { stdio: 'ignore' });

  const playlistText = fs.readFileSync(path.join(mediaDir, 'index.m3u8'), 'utf8')
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.indexOf('#') === 0) return trimmed;
      return path.basename(trimmed);
    })
    .join('\n');
  fs.writeFileSync(path.join(mediaDir, 'index.m3u8'), playlistText);
  const playlistNames = playlistText.split(/\r?\n/).map(line => line.trim()).filter(line => line && line.indexOf('#') !== 0);
  console.log('segments', playlistNames.length, playlistNames.slice(0, 3).join(','));
  assert.ok(playlistNames.length > 10, 'need more than 10 segments to prove queued items stop, got ' + playlistNames.length);

  const files = new Map();
  for (const name of fs.readdirSync(mediaDir)) {
    files.set(name, fs.readFileSync(path.join(mediaDir, name)));
  }
  const sampleTs = files.get(playlistNames[0]);
  let delayMs = 0;
  const failNames = new Set();
  const requestLog = [];
  const fault = { prefix: '', after: Infinity, served: 0, okNames: new Set() };
  let liveSegments = [];
  const liveBytes = sampleTs;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const name = decodeURIComponent(url.pathname.split('/').pop() || '');
    requestLog.push({ name, at: Date.now() });
    if (fault.prefix && name.startsWith(fault.prefix) && name.endsWith('.ts')) {
      const n = fault.served++;
      if (n >= fault.after) {
        req.socket.destroy();
        return;
      }
      fault.okNames.add(name);
    }
    if (name === 'live.m3u8') {
      const windowed = liveSegments.slice(-4);
      const mediaSequence = Math.max(0, liveSegments.length - windowed.length);
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:' + mediaSequence
      ].concat(windowed.map(item => '#EXTINF:1.000,\n' + item)).join('\n') + '\n';
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end(body);
      return;
    }
    const delay = name.endsWith('.m3u8') ? 0 : delayMs;
    setTimeout(() => {
      if (failNames.has(name) || (name.endsWith('.ts') && !files.has(name) && name.indexOf('live-') !== 0)) {
        res.statusCode = 404;
        res.end('missing');
        return;
      }
      if (name.indexOf('live-') === 0) {
        res.end(liveBytes);
        return;
      }
      const body = files.get(name);
      if (!body) {
        res.statusCode = 404;
        res.end('missing');
        return;
      }
      res.end(body);
    }, delay);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port + '/';
  console.log('server', base);

  const shortPlaylist = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD'];
  playlistNames.slice(0, 4).forEach(name => {
    shortPlaylist.push('#EXTINF:1.000,', name);
  });
  shortPlaylist.push('#EXT-X-ENDLIST');
  files.set('short.m3u8', Buffer.from(shortPlaylist.join('\n') + '\n'));
  files.set('fail.m3u8', Buffer.from(shortPlaylist.join('\n').replace('short.m3u8', 'fail.m3u8') + '\n'));
  const failPlaylist = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD'];
  ['keep-a.ts', 'bad.ts', 'keep-b.ts'].forEach(name => {
    if (name !== 'bad.ts') files.set(name, sampleTs);
    failPlaylist.push('#EXTINF:1.000,', name);
  });
  failPlaylist.push('#EXT-X-ENDLIST');
  files.set('fail.m3u8', Buffer.from(failPlaylist.join('\n') + '\n'));

  const batchPlaylist = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD'];
  playlistNames.slice(0, 4).forEach(name => batchPlaylist.push('#EXTINF:1.000,', name));
  batchPlaylist.push('#EXT-X-ENDLIST');
  files.set('batch.m3u8', Buffer.from(batchPlaylist.join('\n') + '\n'));

  let session = null;
  let liveTimer = null;
  try {
    const debugPort = await freePort();
    session = await launchApp(userData, debugPort);
    await sleep(2500);
    const earlyLog = fs.existsSync(path.join(userData, 'logs', 'error.log'))
      ? fs.readFileSync(path.join(userData, 'logs', 'error.log'), 'utf8')
      : '';
    assert.ok(earlyLog.indexOf('Unexpected token u') < 0, earlyLog);
    assert.ok(earlyLog.indexOf('HLSDownload/package.json') < 0, earlyLog);
    assert.ok(earlyLog.indexOf('unhandledRejection') < 0, earlyLog);
    console.log('update check stayed quiet');

    delayMs = 1000;
    const stopReply = await session.cdp.evaluate(addTask, { url: base + 'index.m3u8', taskName: 'stop-task' });
    assert.strictEqual(stopReply.code, 0, JSON.stringify(stopReply));
    const stopUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'stop-task')[0];
      const requested = requestLog.filter(item => playlistNames.indexOf(item.name) >= 0).length;
      if (task && requested >= 8) return { ui, task };
      return null;
    }, 20000, 'stop-task started');
    assert.strictEqual(buttonFor(stopUi.ui, stopUi.task.id).value, '停止');
    const beforeStop = new Set(requestLog.filter(item => playlistNames.indexOf(item.name) >= 0).map(item => item.name));
    const clickStop = await session.cdp.evaluate(clickButton, { id: stopUi.task.id });
    assert.strictEqual(clickStop.ok, true, JSON.stringify(clickStop));
    await sleep(1800);
    const lateNames = requestLog.filter(item => playlistNames.indexOf(item.name) >= 0).map(item => item.name);
    const queued = playlistNames.filter((name, index) => index >= 10 && lateNames.indexOf(name) >= 0);
    assert.deepStrictEqual(queued, [], 'segments past the concurrency window were requested: ' + queued.join(','));
    assert.ok(beforeStop.size <= 10, 'too many segments started before stop: ' + beforeStop.size);
    const stoppedUi = await session.cdp.evaluate(readVideos);
    const stopped = named(stoppedUi.videos, 'stop-task');
    assert.strictEqual(stopped.length, 1);
    assert.strictEqual(stopped[0].state, 'stopped');
    assert.ok(stopped[0].status.indexOf('已停止') === 0, stopped[0].status);
    assert.strictEqual(buttonFor(stoppedUi, stopped[0].id).value, '重新开始');
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'config_videos.json'), 'utf8'));
    assert.strictEqual(saved.filter(video => video.taskName === 'stop-task').length, 1);
    console.log('stop left queued segments idle', { started: beforeStop.size, total: playlistNames.length });

    delayMs = 0;
    const restartAt = Date.now();
    const clickRestart = await session.cdp.evaluate(clickButton, { id: stopped[0].id });
    assert.strictEqual(clickRestart.value, '重新开始');
    const resumed = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'stop-task')[0];
      const button = buttonFor(ui, task.id);
      if (task && task.state === 'downloading' && button && button.value === '停止') return ui;
      return null;
    }, 15000, 'resume shows 停止');
    const refreshed = await session.cdp.evaluate(refreshList);
    const refreshedTask = refreshed.find(video => video.taskName === 'stop-task');
    assert.ok(refreshedTask.state === 'downloading' || refreshedTask.state === 'merging' || refreshedTask.state === 'completed');
    const afterRefresh = await session.cdp.evaluate(readVideos);
    const refreshTask = named(afterRefresh.videos, 'stop-task')[0];
    const refreshButton = buttonFor(afterRefresh, refreshTask.id);
    if (refreshTask.state === 'downloading') assert.strictEqual(refreshButton.value, '停止');
    if (refreshTask.state === 'merging') assert.strictEqual(refreshButton.value, '合并中');
    if (refreshTask.state === 'completed') assert.strictEqual(refreshButton.value, '已完成');
    const doneUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'stop-task')[0];
      if (task && (task.state === 'completed' || task.state === 'failed')) return ui;
      return null;
    }, 60000, 'stop-task finished');
    const doneTask = named(doneUi.videos, 'stop-task')[0];
    assert.strictEqual(named(doneUi.videos, 'stop-task').length, 1);
    assert.strictEqual(doneTask.state, 'completed', JSON.stringify(doneTask));
    assert.strictEqual(buttonFor(doneUi, doneTask.id).value, '已完成');
    assert.strictEqual(buttonFor(doneUi, doneTask.id).disabled, true);
    const redownloaded = requestLog.filter(item => item.at >= restartAt && beforeStop.has(item.name));
    assert.deepStrictEqual(redownloaded.map(item => item.name), [], 'already downloaded segments were requested again');
    assert.ok(fs.existsSync(path.join(saveDir, 'stop-task.mp4')), 'merged mp4 missing');
    const again = requestLog.length;
    await session.cdp.evaluate(ipcToggle, { id: doneTask.id });
    await session.cdp.evaluate(clickButton, { id: doneTask.id });
    await sleep(600);
    const afterDoneClick = await session.cdp.evaluate(readVideos);
    assert.strictEqual(named(afterDoneClick.videos, 'stop-task').length, 1);
    assert.strictEqual(named(afterDoneClick.videos, 'stop-task')[0].state, 'completed');
    assert.strictEqual(requestLog.length, again);
    console.log('resume completed without duplicate downloads');

    failNames.add('bad.ts');
    const failReply = await session.cdp.evaluate(addTask, { url: base + 'fail.m3u8', taskName: 'fail-task' });
    assert.strictEqual(failReply.code, 0, JSON.stringify(failReply));
    const failedUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'fail-task')[0];
      if (task && task.state === 'failed') return ui;
      return null;
    }, 30000, 'fail-task');
    const failedTask = named(failedUi.videos, 'fail-task')[0];
    assert.ok(failedTask.status.indexOf('失败') >= 0, failedTask.status);
    assert.strictEqual(buttonFor(failedUi, failedTask.id).value, '重新开始');
    assert.strictEqual(named(failedUi.videos, 'fail-task').length, 1);
    failNames.delete('bad.ts');
    files.set('bad.ts', sampleTs);
    const failRestartAt = Date.now();
    await session.cdp.evaluate(clickButton, { id: failedTask.id });
    const failDone = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'fail-task')[0];
      if (task && task.state === 'completed') return ui;
      return null;
    }, 30000, 'fail-task resume');
    assert.strictEqual(named(failDone.videos, 'fail-task').length, 1);
    const failAgain = requestLog.filter(item => item.at >= failRestartAt && (item.name === 'keep-a.ts' || item.name === 'keep-b.ts'));
    assert.deepStrictEqual(failAgain, []);
    console.log('failed task resumed from existing segments');

    delayMs = 700;
    const rapidReply = await session.cdp.evaluate(addTask, { url: base + 'index.m3u8', taskName: 'rapid-task' });
    assert.strictEqual(rapidReply.code, 0, JSON.stringify(rapidReply));
    const rapidUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'rapid-task')[0];
      if (task && task.state === 'downloading') return ui;
      return null;
    }, 15000, 'rapid-task');
    const rapidTask = named(rapidUi.videos, 'rapid-task')[0];
    const logBeforeBurst = fs.readFileSync(path.join(userData, 'logs', 'all.log'), 'utf8');
    const beginsBefore = countBegins(logBeforeBurst, rapidTask.id);
    await session.cdp.evaluate(burstToggle, { id: rapidTask.id, count: 9 });
    await sleep(1500);
    const rapidAfter = await session.cdp.evaluate(readVideos);
    const rapidLeft = named(rapidAfter.videos, 'rapid-task');
    assert.strictEqual(rapidLeft.length, 1);
    assert.strictEqual(rapidLeft[0].state, 'stopped', JSON.stringify(rapidLeft[0]));
    assert.ok(rapidLeft[0].status.indexOf('合并') < 0, rapidLeft[0].status);
    assert.notStrictEqual(rapidLeft[0].state, 'completed');
    const beginsAfter = countBegins(fs.readFileSync(path.join(userData, 'logs', 'all.log'), 'utf8'), rapidTask.id);
    assert.ok(beginsAfter - beginsBefore <= 1, 'extra runs started: ' + (beginsAfter - beginsBefore));
    const savedRapid = JSON.parse(fs.readFileSync(path.join(userData, 'config_videos.json'), 'utf8'));
    assert.strictEqual(savedRapid.filter(video => video.id === rapidTask.id).length, 1);
    console.log('rapid clicks stayed on one run', { beginsBefore, beginsAfter });

    const completedId = doneTask.id;
    const rapidId = rapidTask.id;
    await stopApp(session);
    session = null;
    const debugPort2 = await freePort();
    session = await launchApp(userData, debugPort2);
    const restored = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      if (ui && named(ui.videos, 'stop-task').length && named(ui.videos, 'rapid-task').length) return ui;
      return null;
    }, 15000, 'restored list');
    const restoredDone = named(restored.videos, 'stop-task')[0];
    const restoredRapid = named(restored.videos, 'rapid-task')[0];
    assert.strictEqual(restoredDone.state, 'completed');
    assert.strictEqual(buttonFor(restored, restoredDone.id).value, '已完成');
    assert.strictEqual(buttonFor(restored, restoredDone.id).disabled, true);
    assert.strictEqual(restoredRapid.state, 'stopped');
    assert.strictEqual(buttonFor(restored, restoredRapid.id).value, '重新开始');
    assert.strictEqual(String(restoredDone.id), String(completedId));
    assert.strictEqual(String(restoredRapid.id), String(rapidId));
    const requestsBeforeCompletedClick = requestLog.length;
    await session.cdp.evaluate(ipcToggle, { id: restoredDone.id });
    await sleep(400);
    assert.strictEqual(requestLog.length, requestsBeforeCompletedClick);
    assert.strictEqual(named((await session.cdp.evaluate(readVideos)).videos, 'stop-task').length, 1);
    delayMs = 0;
    await session.cdp.evaluate(clickButton, { id: restoredRapid.id });
    const rapidResumed = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'rapid-task')[0];
      if (task && task.state !== 'stopped') return ui;
      return null;
    }, 20000, 'restored rapid resume');
    assert.strictEqual(named(rapidResumed.videos, 'rapid-task').length, 1);
    console.log('restored buttons and resume', named(rapidResumed.videos, 'rapid-task')[0].state);

    liveSegments = ['live-000.ts', 'live-001.ts'];
    let liveSeq = 2;
    liveTimer = setInterval(() => {
      liveSegments.push('live-' + String(liveSeq).padStart(3, '0') + '.ts');
      liveSeq++;
    }, 400);
    const liveReply = await session.cdp.evaluate(addTask, { url: base + 'live.m3u8', taskName: 'live-task' });
    assert.strictEqual(liveReply.code, 0, JSON.stringify(liveReply));
    const liveUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'live-task')[0];
      if (task && task.status && task.status.indexOf('直播中') === 0) return ui;
      return null;
    }, 15000, 'live started');
    const liveTask = named(liveUi.videos, 'live-task')[0];
    assert.strictEqual(buttonFor(liveUi, liveTask.id).value, '停止');
    await session.cdp.evaluate(clickButton, { id: liveTask.id });
    const liveStopped = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'live-task')[0];
      if (task && task.state === 'stopped') return ui;
      return null;
    }, 15000, 'live stop');
    assert.strictEqual(named(liveStopped.videos, 'live-task').length, 1);
    assert.strictEqual(buttonFor(liveStopped, liveTask.id).value, '重新开始');
    await sleep(400);
    const liveRequests = requestLog.length;
    await sleep(900);
    assert.strictEqual(requestLog.length, liveRequests, 'live kept requesting after stop');
    await session.cdp.evaluate(clickButton, { id: liveTask.id });
    const liveAgain = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'live-task')[0];
      if (task && task.state === 'downloading' && task.status.indexOf('直播中') === 0) return ui;
      return null;
    }, 15000, 'live restart');
    assert.strictEqual(named(liveAgain.videos, 'live-task').length, 1);
    await session.cdp.evaluate(clickButton, { id: liveTask.id });
    const liveStoppedAgain = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const rows = named(ui.videos, 'live-task');
      if (rows.length === 1 && rows[0].state === 'stopped') return ui;
      return null;
    }, 15000, 'live stop again');
    assert.strictEqual(named(liveStoppedAgain.videos, 'live-task').length, 1);
    console.log('live stop/restart kept a single task');

    delayMs = 800;
    const batchAt = Date.now();
    await session.cdp.evaluate(addBatch, {
      urls: base + 'batch.m3u8----batch-a\n' + base + 'batch.m3u8----batch-b'
    });
    const batchUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      if (named(ui.videos, 'batch-a').length && named(ui.videos, 'batch-b').length) return ui;
      return null;
    }, 15000, 'batch tasks');
    const batchA = named(batchUi.videos, 'batch-a')[0];
    await session.cdp.evaluate(clickButton, { id: batchA.id });
    const batchStopped = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'batch-a')[0];
      if (task && task.state === 'stopped') return ui;
      return null;
    }, 10000, 'batch-a stop');
    assert.strictEqual(named(batchStopped.videos, 'batch-a').length, 1);
    assert.strictEqual(named(batchStopped.videos, 'batch-b').length, 1);
    assert.strictEqual(buttonFor(batchStopped, batchA.id).value, '重新开始');
    const batchBDone = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'batch-b')[0];
      if (task && task.state === 'completed') return ui;
      return null;
    }, 20000, 'batch-b complete');
    assert.strictEqual(named(batchBDone.videos, 'batch-a')[0].state, 'stopped');
    delayMs = 0;
    await session.cdp.evaluate(clickButton, { id: batchA.id });
    const batchADone = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'batch-a')[0];
      if (task && task.state === 'completed') return ui;
      return null;
    }, 20000, 'batch-a resume');
    assert.strictEqual(named(batchADone.videos, 'batch-a').length, 1);
    assert.strictEqual(named(batchADone.videos, 'batch-b').length, 1);
    const batchRecords = JSON.parse(fs.readFileSync(path.join(userData, 'config_videos.json'), 'utf8'))
      .filter(video => video.taskName === 'batch-a' || video.taskName === 'batch-b');
    assert.strictEqual(batchRecords.length, 2);
    assert.ok(requestLog.some(item => item.at >= batchAt && item.name === 'batch.m3u8'));
    console.log('batch stop/resume did not duplicate tasks');

    function listTs(dir) {
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter(name => name.endsWith('.ts')).sort().map(name => ({
        name: name,
        size: fs.statSync(path.join(dir, name)).size
      }));
    }
    function playlistFor(names) {
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD'];
      names.forEach(name => {
        files.set(name, sampleTs);
        lines.push('#EXTINF:1.000,', name);
      });
      lines.push('#EXT-X-ENDLIST');
      return Buffer.from(lines.join('\n') + '\n');
    }
    const recoverNames = ['recover-a.ts', 'recover-b.ts', 'recover-c.ts', 'recover-d.ts'];
    files.set('recover.m3u8', playlistFor(recoverNames));
    const holdNames = ['hold-a.ts', 'hold-b.ts', 'hold-c.ts', 'hold-d.ts'];
    files.set('hold.m3u8', playlistFor(holdNames));

    delayMs = 0;
    fault.prefix = 'recover-';
    fault.after = 2;
    fault.served = 0;
    fault.okNames = new Set();
    const recoverReply = await session.cdp.evaluate(addTask, { url: base + 'recover.m3u8', taskName: 'recover-task' });
    assert.strictEqual(recoverReply.code, 0, JSON.stringify(recoverReply));
    const dropped = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'recover-task')[0];
      const filesNow = listTs(path.join(saveDir, 'recover-task'));
      if (task && task.status && task.status.indexOf('网络中断') >= 0 && filesNow.length >= 1) return { ui, filesNow };
      return null;
    }, 20000, 'recover waiting');
    const droppedTask = named(dropped.ui.videos, 'recover-task')[0];
    assert.strictEqual(named(dropped.ui.videos, 'recover-task').length, 1);
    assert.strictEqual(droppedTask.state, 'downloading', JSON.stringify(droppedTask));
    assert.notStrictEqual(droppedTask.state, 'failed');
    assert.strictEqual(buttonFor(dropped.ui, droppedTask.id).value, '停止');
    dropped.filesNow.forEach(file => assert.ok(file.size > 0, file.name));
    const keptOk = new Set(fault.okNames);
    const recoveredAt = Date.now();
    fault.after = Infinity;
    const recoverDone = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'recover-task')[0];
      if (task && task.state === 'failed') throw new Error('recover marked failed ' + JSON.stringify(task));
      if (task && task.state === 'completed') return ui;
      return null;
    }, 45000, 'recover merge');
    const recoverTask = named(recoverDone.videos, 'recover-task')[0];
    assert.strictEqual(named(recoverDone.videos, 'recover-task').length, 1);
    assert.strictEqual(recoverTask.state, 'completed', JSON.stringify(recoverTask));
    assert.strictEqual(buttonFor(recoverDone, recoverTask.id).value, '已完成');
    assert.strictEqual(buttonFor(recoverDone, recoverTask.id).disabled, true);
    const keptAfter = listTs(path.join(saveDir, 'recover-task'));
    dropped.filesNow.forEach(file => {
      const again = keptAfter.find(item => item.name === file.name);
      assert.ok(again, 'dropped segment disappeared ' + file.name);
      assert.strictEqual(again.size, file.size);
    });
    assert.strictEqual(keptAfter.length, recoverNames.length);
    assert.ok(fs.existsSync(path.join(saveDir, 'recover-task.mp4')), 'merged mp4 missing after reconnect');
    const replayed = requestLog.filter(item => item.at >= recoveredAt && keptOk.has(item.name));
    assert.deepStrictEqual(replayed.map(item => item.name), [], 'finished segments were downloaded again');
    console.log('disconnect kept segments and merged', { kept: dropped.filesNow.length });

    fault.prefix = 'hold-';
    fault.after = 0;
    fault.served = 0;
    fault.okNames = new Set();
    const holdReply = await session.cdp.evaluate(addTask, { url: base + 'hold.m3u8', taskName: 'hold-task' });
    assert.strictEqual(holdReply.code, 0, JSON.stringify(holdReply));
    const holdUi = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'hold-task')[0];
      if (task && task.status && task.status.indexOf('网络中断') >= 0 && task.state === 'downloading') return ui;
      return null;
    }, 20000, 'hold waiting');
    const holdTask = named(holdUi.videos, 'hold-task')[0];
    assert.strictEqual(named(holdUi.videos, 'hold-task').length, 1);
    assert.strictEqual(buttonFor(holdUi, holdTask.id).value, '停止');
    await session.cdp.evaluate(clickButton, { id: holdTask.id });
    const holdStopped = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const task = named(ui.videos, 'hold-task')[0];
      if (task && task.state === 'stopped') return ui;
      return null;
    }, 15000, 'hold stop');
    const holdStoppedTask = named(holdStopped.videos, 'hold-task')[0];
    assert.strictEqual(named(holdStopped.videos, 'hold-task').length, 1);
    assert.ok(holdStoppedTask.status.indexOf('已停止') === 0, holdStoppedTask.status);
    assert.strictEqual(buttonFor(holdStopped, holdStoppedTask.id).value, '重新开始');
    await sleep(400);
    const holdHits = () => requestLog.filter(item => item.name.startsWith('hold-') && item.name.endsWith('.ts')).length;
    const holdAfterStop = holdHits();
    await sleep(3000);
    assert.strictEqual(holdHits(), holdAfterStop, 'download continued after stop');
    fault.after = Infinity;
    await session.cdp.evaluate(clickButton, { id: holdStoppedTask.id });
    const holdDone = await waitFor(async () => {
      const ui = await session.cdp.evaluate(readVideos);
      const rows = named(ui.videos, 'hold-task');
      if (rows.length === 1 && rows[0].state === 'completed') return ui;
      if (rows.length === 1 && rows[0].state === 'failed') throw new Error('hold restart failed ' + JSON.stringify(rows[0]));
      return null;
    }, 45000, 'hold restart');
    assert.strictEqual(named(holdDone.videos, 'hold-task').length, 1);
    assert.strictEqual(buttonFor(holdDone, holdStoppedTask.id).value, '已完成');
    assert.strictEqual(buttonFor(holdDone, holdStoppedTask.id).disabled, true);
    assert.ok(fs.existsSync(path.join(saveDir, 'hold-task.mp4')), 'restart after disconnect did not merge');
    fault.prefix = '';
    console.log('stop during disconnect and restart still merge');

    const finalError = fs.existsSync(path.join(userData, 'logs', 'error.log'))
      ? fs.readFileSync(path.join(userData, 'logs', 'error.log'), 'utf8')
      : '';
    assert.ok(finalError.indexOf('Unexpected token u') < 0, finalError.slice(0, 500));
    assert.ok(finalError.indexOf('unhandledRejection') < 0, finalError.slice(0, 500));
    console.log('e2e passed');
  } finally {
    if (liveTimer) clearInterval(liveTimer);
    await stopApp(session);
    server.close();
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
