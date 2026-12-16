const assert = require('assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const winston = require('winston');
const taskState = require('../lib/task-state');
const updateCheck = require('../lib/update-check');
const openFolder = require('../lib/open-folder');

let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log('ok - ' + name);
  } catch (error) {
    failed++;
    console.error('not ok - ' + name);
    console.error(error && error.stack || error);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (error) {
    failed++;
    console.error('not ok - ' + name);
    console.error(error && error.stack || error);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('undefined body is not valid JSON and used to be parsed anyway', () => {
  const logger = winston.createLogger({
    silent: true,
    transports: [new winston.transports.Console({ silent: true })]
  });
  const returned = logger.error(new Error('Response code 404 (Not Found)'));
  assert.strictEqual(returned, logger);
  const body = returned.body;
  assert.strictEqual(body, undefined);
  assert.ok(body != '');
  assert.throws(() => JSON.parse(body), SyntaxError);
  assert.strictEqual(updateCheck.parseRemotePackage(body), null);
  assert.strictEqual(updateCheck.parseRemotePackage(''), null);
  assert.strictEqual(updateCheck.parseRemotePackage('undefined'), null);
  assert.strictEqual(updateCheck.parseRemotePackage('<html>备案</html>'), null);
  assert.strictEqual(updateCheck.parseRemotePackage('{"name":"x"}'), null);
});

test('a real package.json is accepted and compared', () => {
  const parsed = updateCheck.parseRemotePackage('{"version":"2.0.9","name":"m3u8-downloader"}');
  assert.strictEqual(parsed.version, '2.0.9');
  assert.strictEqual(updateCheck.isNewerVersion('2.0.9', '2.0.8'), true);
  assert.strictEqual(updateCheck.isNewerVersion('2.0.8', '2.0.8'), false);
  assert.strictEqual(updateCheck.isNewerVersion('2.0.7', '2.0.8'), false);
  assert.strictEqual(updateCheck.isNewerVersion('1.3', '1.2.9999'), true);
});

async function main() {
  await testAsync('failed update host falls through without throwing', async () => {
    const calls = [];
    const got = async (url) => {
      calls.push(url);
      if (String(url).includes('heisir')) {
        const error = new Error('Response code 404 (Not Found)');
        throw error;
      }
      return { body: JSON.stringify({ version: '3.1.0' }) };
    };
    const remote = await updateCheck.fetchLatestPackage(got, [
      'https://tools.heisir.cn/HLSDownload/package.json',
      'https://example.test/package.json'
    ], {});
    assert.strictEqual(remote.version, '3.1.0');
    assert.strictEqual(calls.length, 2);

    const htmlGot = async (url) => {
      if (String(url).includes('first')) return { body: '<html>blocked</html>' };
      throw new Error('network down');
    };
    assert.strictEqual(await updateCheck.fetchLatestPackage(htmlGot, ['https://first', 'https://second'], {}), null);
  });

  test('button label follows task state, including after a list reload', () => {
    assert.strictEqual(taskState.startStopLabel({ state: 'downloading' }), '停止');
    assert.strictEqual(taskState.startStopLabel({ state: 'stopped' }), '重新开始');
    assert.strictEqual(taskState.startStopLabel({ state: 'failed' }), '重新开始');
    assert.strictEqual(taskState.startStopLabel({ state: 'completed' }), '已完成');
    assert.strictEqual(taskState.startStopLabel({ state: 'merging' }), '合并中');
    assert.strictEqual(taskState.isStartStopDisabled({ state: 'completed' }), true);
    assert.strictEqual(taskState.isStartStopDisabled({ state: 'merging' }), true);
    assert.strictEqual(taskState.isStartStopDisabled({ state: 'downloading' }), false);
    assert.strictEqual(taskState.isStartStopDisabled({ state: 'stopped' }), false);
    assert.strictEqual(taskState.isStartStopDisabled({ state: 'failed' }), false);
  });

  test('restarted tasks and duplicates get a stable state', () => {
    const loaded = taskState.normalizeVideoList([
      { id: 1, status: '下载中...3/10', state: 'downloading', segment_downloaded: 3, segment_total: 10 },
      { id: 2, status: '已完成', videopath: '/tmp/a.mp4', segment_downloaded: 10, segment_total: 10 },
      { id: 2, status: '初始化...', segment_downloaded: 0, segment_total: 10 },
      { id: 3, status: '多次尝试，下载片段失败', segment_downloaded: 4, segment_total: 10 },
      { id: 4, status: '已完成，未发现本地FFMPEG，不进行合成。' },
      { id: 5, status: '已完成，下载失败' },
      { id: 6, status: '合并中[40%]', segment_downloaded: 8, segment_total: 8 },
      { id: 7, status: '直播中... [2]', isLiving: true, segment_downloaded: 2 }
    ]);
    assert.strictEqual(loaded.changed, true);
    assert.strictEqual(loaded.videos.length, 7);
    const byId = Object.fromEntries(loaded.videos.map(video => [video.id, video]));
    assert.strictEqual(byId[1].state, 'stopped');
    assert.strictEqual(byId[1].status, '已停止 3/10');
    assert.strictEqual(byId[2].state, 'completed');
    assert.strictEqual(byId[2].status, '已完成');
    assert.strictEqual(byId[3].state, 'failed');
    assert.strictEqual(taskState.startStopLabel(byId[3]), '重新开始');
    assert.strictEqual(byId[4].state, 'completed');
    assert.strictEqual(byId[5].state, 'failed');
    assert.strictEqual(byId[6].state, 'stopped');
    assert.strictEqual(byId[7].state, 'stopped');
    assert.strictEqual(taskState.startStopLabel(byId[2]), '已完成');
    assert.strictEqual(taskState.isStartStopDisabled(byId[2]), true);
  });

  test('already downloaded segments are not queued again', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-seg-'));
    fs.writeFileSync(path.join(dir, '000001.ts'), Buffer.from('a'));
    fs.writeFileSync(path.join(dir, '000003.ts'), Buffer.from('c'));
    fs.writeFileSync(path.join(dir, '000004.ts'), Buffer.alloc(0));
    const plan = taskState.inspectSegments(dir, 4, fs);
    assert.strictEqual(plan.downloaded, 2);
    assert.deepStrictEqual(plan.pending, [1, 3]);
  });

  await testAsync('stop invalidates the old run even if the flag is turned back on', async () => {
    const registry = taskState.createRunRegistry();
    const video = { status: '' };
    const run1 = registry.begin(7);
    await run1.prev;
    const stale = () => {
      if (run1.isActive()) video.status = 'stale';
    };
    registry.stop(7);
    registry.globalCond[7] = true;
    assert.strictEqual(run1.isActive(), false);
    stale();
    assert.strictEqual(video.status, '');
    const run2 = registry.begin(7);
    let run2Active = false;
    const run2Ready = run2.prev.then(() => {
      run2Active = run2.isActive();
      video.status = 'fresh';
      stale();
    });
    run1.finish();
    await run2Ready;
    assert.strictEqual(run2Active, true);
    assert.strictEqual(video.status, 'fresh');
    run2.finish();
    assert.strictEqual(registry.isRunning(7), false);
  });

  await testAsync('a new run waits for the old queue and only the latest run commits', async () => {
    const registry = taskState.createRunRegistry();
    const events = [];
    function start(name, hold) {
      const run = registry.begin(1);
      return (async () => {
        try {
          await run.prev;
          if (!run.isActive()) {
            events.push(name + ':cancel');
            return;
          }
          events.push(name + ':work');
          await sleep(hold);
          if (!run.isActive()) {
            events.push(name + ':cancel-after');
            return;
          }
          events.push(name + ':commit');
        } finally {
          run.finish();
        }
      })();
    }

    const first = start('old', 40);
    await sleep(5);
    registry.stop(1);
    const second = start('new', 10);
    await Promise.all([first, second]);
    assert.ok(events.includes('old:cancel') || events.includes('old:cancel-after'));
    assert.ok(!events.includes('old:commit'));
    assert.deepStrictEqual(events.filter(item => item.endsWith(':commit')), ['new:commit']);
  });

  await testAsync('rapid toggles leave a single active run', async () => {
    const registry = taskState.createRunRegistry();
    const events = [];
    const jobs = [];
    function start() {
      const run = registry.begin(3);
      const gen = run.gen;
      jobs.push((async () => {
        try {
          await run.prev;
          if (!run.isActive()) {
            events.push('cancel:' + gen);
            return;
          }
          events.push('work:' + gen);
          await sleep(20);
          if (!run.isActive()) {
            events.push('cancel-after:' + gen);
            return;
          }
          events.push('commit:' + gen);
        } finally {
          run.finish();
        }
      })());
    }
    for (let i = 0; i < 9; i++) {
      if (registry.isRunning(3)) registry.stop(3);
      else start();
    }
    await Promise.all(jobs);
    const commits = events.filter(item => item.startsWith('commit:'));
    assert.strictEqual(commits.length, 1);
    assert.strictEqual(registry.isRunning(3), false);
  });

  test('a disconnect keeps the downloading state and reloads as stopped', () => {
    const video = {
      id: 8,
      status: '网络中断，等待恢复 4/10',
      state: 'downloading',
      segment_downloaded: 4,
      segment_total: 10
    };
    assert.strictEqual(taskState.startStopLabel(video), '停止');
    assert.strictEqual(taskState.isStartStopDisabled(video), false);
    assert.strictEqual(taskState.reconnectStatus(video), '网络中断，等待恢复 4/10');
    assert.strictEqual(taskState.reconnectStatus({ isLiving: true, segment_downloaded: 3 }), '网络中断，等待恢复 [3]');
    assert.strictEqual(taskState.reconnectStatus({ segment_total: 0 }), '网络中断，等待恢复...');
    const loaded = taskState.normalizeVideoList([video]);
    assert.strictEqual(loaded.videos[0].state, 'stopped');
    assert.strictEqual(loaded.videos[0].status, '已停止 4/10');
    assert.strictEqual(taskState.startStopLabel(loaded.videos[0]), '重新开始');
  });

  test('connection failures stay recoverable and http 404 still fails', () => {
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
    const timedOut = Object.assign(new Error("Timeout awaiting 'socket' for 600000ms"), { name: 'TimeoutError', code: 'ETIMEDOUT' });
    const missing = Object.assign(new Error('Response code 404 (Not Found)'), {
      name: 'HTTPError',
      code: 'ERR_NON_2XX_3XX_RESPONSE',
      response: { statusCode: 404 }
    });
    const unavailable = Object.assign(new Error('Response code 503 (Service Unavailable)'), {
      name: 'HTTPError',
      code: 'ERR_NON_2XX_3XX_RESPONSE',
      response: { statusCode: 503 }
    });
    assert.strictEqual(taskState.isTransientNetworkError(reset), true);
    assert.strictEqual(taskState.isTransientNetworkError(refused), true);
    assert.strictEqual(taskState.isTransientNetworkError(timedOut), true);
    assert.strictEqual(taskState.isTransientNetworkError(unavailable), true);
    assert.strictEqual(taskState.isTransientNetworkError(missing), false);
    assert.strictEqual(taskState.isTransientNetworkError(null), false);
    assert.strictEqual(taskState.segmentFailureAction(missing, 0).action, 'retry');
    assert.strictEqual(taskState.segmentFailureAction(missing, 9).action, 'fail');
    let used = 0;
    for (let i = 0; i < 12; i++) {
      const decision = taskState.segmentFailureAction(reset, used);
      used = decision.permanentRetries;
      assert.strictEqual(decision.action, 'reconnect');
    }
    assert.strictEqual(used, 0);
    const offline = { state: 'downloading', segment_downloaded: 2, segment_total: 6, status: '下载中...2/6' };
    assert.strictEqual(taskState.markReconnect(offline), true);
    assert.strictEqual(offline.state, 'downloading');
    assert.strictEqual(offline.status, '网络中断，等待恢复 2/6');
    offline.state = 'stopped';
    assert.strictEqual(taskState.markReconnect(offline), false);
    assert.strictEqual(offline.status, '网络中断，等待恢复 2/6');
  });

  await testAsync('reconnect wait is shared, stops with the task, and ends after a success', async () => {
    let sleeps = 0;
    const gate = taskState.createReconnectGate({
      baseDelay: 300,
      maxDelay: 2000,
      sliceMs: 100,
      sleep: async () => { sleeps += 1; }
    });
    const both = await Promise.all([gate.wait(() => true), gate.wait(() => true)]);
    assert.deepStrictEqual(both, [true, true]);
    assert.strictEqual(sleeps, 3);

    let steps = 0;
    let release = () => {};
    const stoppedGate = taskState.createReconnectGate({
      baseDelay: 5000,
      sliceMs: 1000,
      sleep: () => new Promise(resolve => {
        steps += 1;
        release = resolve;
      })
    });
    let active = true;
    const stopped = stoppedGate.wait(() => active);
    active = false;
    release();
    assert.strictEqual(await stopped, false);
    assert.strictEqual(steps, 1);

    steps = 0;
    const earlyGate = taskState.createReconnectGate({
      baseDelay: 5000,
      sliceMs: 1000,
      sleep: () => new Promise(resolve => {
        steps += 1;
        release = resolve;
      })
    });
    const early = earlyGate.wait(() => true);
    earlyGate.noteSuccess();
    release();
    assert.strictEqual(await early, true);
    assert.strictEqual(steps, 1);
  });

  await testAsync('real download errors keep finished segments and continue after the link returns', async () => {
    const download = require('download');
    const http = require('http');
    const timeout = { request: 4000, response: 4000, socket: 4000 };
    function fetchFile(url, filename) {
      const stream = download(url, dir, { filename: filename, timeout: timeout, retries: 0 });
      if (stream && typeof stream.on === 'function') stream.on('error', () => {});
      return stream;
    }
    let drop = false;
    let opened = 0;
    const payload = Buffer.from('segment-bytes');
    const server = http.createServer((req, res) => {
      const name = decodeURIComponent((req.url || '').split('/').pop() || '');
      if (name === 'missing.ts') {
        res.statusCode = 404;
        res.end('missing');
        return;
      }
      if (drop) {
        opened += 1;
        req.socket.destroy();
        return;
      }
      res.end(payload);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port + '/';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-net-'));
    try {
      let httpError = null;
      await fetchFile(base + 'missing.ts', 'missing.ts.dl').catch(err => { httpError = err; });
      assert.ok(httpError, '404 should reject');
      assert.strictEqual(taskState.isTransientNetworkError(httpError), false, JSON.stringify({
        name: httpError && httpError.name,
        code: httpError && httpError.code,
        message: httpError && httpError.message
      }));

      drop = true;
      let resetError = null;
      await fetchFile(base + 'reset.ts', 'reset.ts.dl').catch(err => { resetError = err; });
      assert.ok(resetError, 'reset should reject');
      assert.strictEqual(taskState.isTransientNetworkError(resetError), true, JSON.stringify({
        name: resetError && resetError.name,
        code: resetError && resetError.code,
        message: resetError && resetError.message
      }));
      assert.ok(!fs.existsSync(path.join(dir, 'reset.ts')));

      drop = false;
      const names = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
      for (const name of names.slice(0, 2)) {
        await fetchFile(base + name, name);
      }
      const keptBefore = names.slice(0, 2).map(name => fs.readFileSync(path.join(dir, name)).toString());
      drop = true;
      const video = { state: 'downloading', segment_downloaded: 2, segment_total: 4, status: '下载中...2/4', success: true };
      const gate = taskState.createReconnectGate({ baseDelay: 40, maxDelay: 80, sliceMs: 20 });
      let active = true;
      let sawReconnect = false;
      const pending = names.slice(2);
      while (pending.length) {
        const name = pending[0];
        const partial = path.join(dir, name + '.dl');
        let error = null;
        await fetchFile(base + name, name + '.dl').catch(err => {
          error = err;
          if (fs.existsSync(partial)) fs.unlinkSync(partial);
        });
        if (!error && fs.existsSync(partial) && fs.statSync(partial).size > 0) {
          fs.renameSync(partial, path.join(dir, name));
          gate.noteSuccess();
          video.segment_downloaded += 1;
          video.state = 'downloading';
          video.status = '下载中...' + video.segment_downloaded + '/' + video.segment_total;
          pending.shift();
          continue;
        }
        const decision = taskState.segmentFailureAction(error, 0);
        assert.strictEqual(decision.action, 'reconnect', error && error.message);
        const proceed = await gate.wait(() => active, () => {
          taskState.markReconnect(video);
          sawReconnect = true;
        });
        assert.strictEqual(proceed, true);
        assert.strictEqual(video.state, 'downloading');
        names.slice(0, 2).forEach((item, index) => {
          assert.strictEqual(fs.readFileSync(path.join(dir, item)).toString(), keptBefore[index]);
        });
        drop = false;
      }
      assert.strictEqual(sawReconnect, true);
      assert.ok(video.status.indexOf('网络中断') < 0, video.status);
      assert.strictEqual(video.segment_downloaded, 4);
      names.forEach(name => {
        assert.strictEqual(fs.statSync(path.join(dir, name)).size, payload.length);
      });
      assert.ok(opened >= 1);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('split by segment count keeps a short last part and leaves a single video alone', () => {
    const segments = Array.from({ length: 8 }, (_, index) => ({ duration: 10, uri: 's' + index + '.ts' }));
    const byCount = taskState.describeSplit(segments, { enabled: true, mode: 'count', count: 3 });
    assert.strictEqual(byCount.applied, true);
    assert.deepStrictEqual(byCount.parts.map(part => [part.start, part.end]), [[0, 3], [3, 6], [6, 8]]);
    const exact = taskState.describeSplit(segments.slice(0, 6), { enabled: true, mode: 'count', count: 3 });
    assert.strictEqual(exact.applied, true);
    assert.strictEqual(exact.parts.length, 2);
    const tooBig = taskState.describeSplit(segments, { enabled: true, mode: 'count', count: 8 });
    assert.strictEqual(tooBig.applied, false);
    assert.strictEqual(tooBig.reason, '不足一个分片周期，仍输出一个视频');
    assert.strictEqual(taskState.describeSplit(segments, { enabled: false, mode: 'count', count: 3 }).applied, false);
    assert.strictEqual(taskState.describeSplit(segments, { enabled: false, mode: 'count', count: 3 }).reason, '');
    assert.strictEqual(taskState.normalizeSplitRequest({ enabled: true, mode: 'count', count: 0 }), null);
    assert.strictEqual(taskState.shouldExpandSplit({ split: { enabled: true, mode: 'count', count: 3 } }), true);
    assert.strictEqual(taskState.shouldExpandSplit({ id: 5, split: { enabled: true, mode: 'count', count: 3 } }), false);
    assert.strictEqual(taskState.shouldExpandSplit({ splitPart: { start: 0, end: 1 }, split: { enabled: true, mode: 'count', count: 3 } }), false);
  });

  test('split by duration closes a part when the target is reached and keeps the short tail', () => {
    const segments = [10, 10, 10, 10, 10, 10, 10, 10].map(duration => ({ duration: duration }));
    const plan = taskState.describeSplit(segments, { enabled: true, mode: 'duration', minutes: 1 });
    assert.strictEqual(plan.applied, true);
    assert.strictEqual(plan.value, 1);
    assert.deepStrictEqual(plan.parts.map(part => [part.start, part.end, part.duration]), [[0, 6, 60], [6, 8, 20]]);
    const exact = taskState.describeSplit(segments.slice(0, 6), { enabled: true, mode: 'duration', minutes: 0.5 });
    assert.deepStrictEqual(exact.parts.map(part => [part.start, part.end, part.duration]), [[0, 3, 30], [3, 6, 30]]);
    const oversized = taskState.describeSplit(
      [{ duration: 90 }, { duration: 10 }, { duration: 10 }],
      { enabled: true, mode: 'duration', minutes: 1 }
    );
    assert.deepStrictEqual(oversized.parts.map(part => [part.start, part.end]), [[0, 1], [1, 3]]);
    const tooShort = taskState.describeSplit(segments, { enabled: true, mode: 'duration', minutes: 60 });
    assert.strictEqual(tooShort.applied, false);
    assert.strictEqual(tooShort.reason, '不足一个时长周期，仍输出一个视频');
    const noDuration = taskState.describeSplit([{ uri: 'a.ts' }, { uri: 'b.ts' }], { enabled: true, mode: 'duration', minutes: 1 });
    assert.strictEqual(noDuration.applied, false);
    assert.strictEqual(noDuration.reason, '播放列表没有时长信息，仍输出一个视频');
    const zeroInMiddle = taskState.describeSplit(
      [{ duration: 10 }, { duration: 0 }, { duration: 10 }],
      { enabled: true, mode: 'duration', minutes: 10 / 60 }
    );
    assert.deepStrictEqual(zeroInMiddle.parts.map(part => [part.start, part.end]), [[0, 1], [1, 3]]);
  });

  test('split jobs are independent tasks and a disabled split keeps the original task', () => {
    const segments = Array.from({ length: 8 }, () => ({ duration: 10 }));
    const source = { url: 'http://example/a.m3u8', taskName: '电影', headers: { Referer: 'http://example' }, split: { enabled: true, mode: 'count', count: 3 } };
    let cursor = 1000;
    const built = taskState.buildSplitJobs(source, segments, (count) => {
      const base = cursor;
      cursor += count;
      return base;
    });
    assert.strictEqual(built.jobs.length, 3);
    assert.strictEqual(source.taskName, '电影');
    assert.strictEqual(source.splitPart, undefined);
    assert.deepStrictEqual(built.jobs.map(job => job.taskName), ['电影_第01段', '电影_第02段', '电影_第03段']);
    assert.deepStrictEqual(built.jobs.map(job => [job.splitPart.start, job.splitPart.end, job.id]), [[0, 3, 1000], [3, 6, 1001], [6, 8, 1002]]);
    assert.strictEqual(built.jobs[2].headers.Referer, 'http://example');
    assert.strictEqual(taskState.splitPartName('电影', 0, 100), '电影_第001段');
    const unnamed = taskState.buildSplitJobs({ url: 'http://example/a.m3u8', taskName: '  ', split: { enabled: true, mode: 'count', count: 4 } }, segments, () => 50);
    assert.strictEqual(unnamed.jobs[0].taskName, '50_第01段');
    const skipped = taskState.buildSplitJobs(source, segments.slice(0, 2), () => 9);
    assert.strictEqual(skipped.jobs.length, 1);
    assert.strictEqual(skipped.jobs[0], source);
    assert.strictEqual(taskState.splitStatusText(8, '00:01:20', built.plan), '点播资源解析成功，有 8 个片段，时长：00:01:20，已按每 3 个分片拆成 3 个视频，即将开始缓存...');
    assert.strictEqual(taskState.splitStatusText(8, '00:01:20', { applied: false, reason: '' }), '点播资源解析成功，有 8 个片段，时长：00:01:20，即将开始缓存...');
    const loaded = taskState.normalizeVideoList([{
      id: 1000,
      status: '下载中...1/3',
      state: 'downloading',
      segment_downloaded: 1,
      segment_total: 3,
      splitPart: { start: 0, end: 3, index: 0, count: 3, mode: 'count', value: 3 }
    }]);
    assert.deepStrictEqual(loaded.videos[0].splitPart, { start: 0, end: 3, index: 0, count: 3, mode: 'count', value: 3 });
    assert.strictEqual(loaded.videos[0].state, 'stopped');
  });

  test('part bounds and encryption sequence stay on the original segment index', () => {
    assert.deepStrictEqual(taskState.partBounds(10, null), { start: 0, end: 10 });
    assert.deepStrictEqual(taskState.partBounds(10, { start: 6, end: 8 }), { start: 6, end: 8 });
    assert.deepStrictEqual(taskState.partBounds(5, { start: 2, end: 9 }), { start: 2, end: 5 });
    assert.deepStrictEqual(taskState.partBounds(4, { start: 9, end: 12 }), { start: 4, end: 4 });
    assert.strictEqual(taskState.segmentIvIndex({ idx: 0 }), 0);
    assert.strictEqual(taskState.segmentIvIndex({ idx: 2 }), 2);
    assert.strictEqual(taskState.segmentIvIndex({ idx: 0, sequence: 6 }), 6);
    const { Parser } = require('m3u8-parser');
    const parser = new Parser();
    parser.push([
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:10.0,',
      'a.ts',
      '#EXTINF:10.0,',
      'b.ts',
      '#EXTINF:10.0,',
      'c.ts',
      '#EXTINF:5.0,',
      'd.ts',
      '#EXT-X-ENDLIST'
    ].join('\n'));
    parser.end();
    const parsed = taskState.describeSplit(parser.manifest.segments, { enabled: true, mode: 'duration', minutes: 0.5 });
    assert.deepStrictEqual(parsed.parts.map(part => [part.start, part.end, part.duration]), [[0, 3, 30], [3, 4, 5]]);
    assert.strictEqual(parser.manifest.endList, true);
  });

  test('fmp4 init segment stays beside the fragments and a later part still gets its map', () => {
    const { Parser } = require('m3u8-parser');
    const parser = new Parser();
    parser.push([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXT-X-MAP:URI="init.m4s?cv=v1&ut=1797010842&rp=p03"',
      '#EXTINF:6.0,',
      'seg-0.m4s?cv=v1&ut=1797010842&rp=p03',
      '#EXTINF:6.0,',
      'seg-1.m4s?cv=v1&ut=1797010842&rp=p03',
      '#EXT-X-MAP:URI="init-b.m4s"',
      '#EXTINF:6.0,',
      'seg-2.m4s?cv=v1&ut=1797010842&rp=p03',
      '#EXT-X-MAP:URI="init.m4s?cv=v1&ut=1797010842&rp=p03"',
      '#EXTINF:6.0,',
      'seg-3.m4s?cv=v1&ut=1797010842&rp=p03',
      '#EXT-X-ENDLIST'
    ].join('\n'));
    parser.end();
    const segments = parser.manifest.segments;
    assert.strictEqual(segments.length, 4);
    assert.strictEqual(segments[0].map.uri, 'init.m4s?cv=v1&ut=1797010842&rp=p03');
    assert.strictEqual(segments[1].map, segments[0].map);
    assert.deepStrictEqual(taskState.initGroups(segments).map(group => group.start), [0, 2, 3]);
    assert.deepStrictEqual(taskState.mergeInputFiles('/videos', segments).map(file => path.basename(file)), [
      '000001.init.ts', '000001.ts', '000002.ts', '000003.init.ts', '000003.ts', '000004.init.ts', '000004.ts'
    ]);
    const tail = segments.slice(1);
    assert.strictEqual(tail[0].map.uri, segments[0].map.uri);
    assert.deepStrictEqual(taskState.mergeInputFiles('/videos', tail).map(file => path.basename(file)), [
      '000001.init.ts', '000001.ts', '000002.init.ts', '000002.ts', '000003.init.ts', '000003.ts'
    ]);
    assert.strictEqual(taskState.initGroups(segments.slice(0, 2)).length, 1);
    assert.deepStrictEqual(taskState.initGroups([{ uri: 'a.ts' }, { uri: 'b.ts' }]), []);
    assert.deepStrictEqual(
      taskState.mergeInputFiles('/videos', [{ uri: 'a.ts' }, { uri: 'b.ts' }]).map(file => path.basename(file)),
      ['000001.ts', '000002.ts']
    );
    const base = 'https://vod-archive-global-cdn-z02.sooplive.com/spkt/vod/20261211/855/299243855/REGL_F638101A_299243855_2_1000k.mp4/manifest.m3u8?cv=v1&ut=1797010842&rp=p03';
    assert.strictEqual(
      taskState.resolveMediaUri(base, segments[0].map.uri, ''),
      'https://vod-archive-global-cdn-z02.sooplive.com/spkt/vod/20261211/855/299243855/REGL_F638101A_299243855_2_1000k.mp4/init.m4s?cv=v1&ut=1797010842&rp=p03'
    );
    assert.notStrictEqual(
      taskState.mapIdentity({ uri: 'main.mp4', byterange: { length: 720, offset: 0 } }),
      taskState.mapIdentity({ uri: 'main.mp4', byterange: { length: 800, offset: 0 } })
    );
    assert.strictEqual(taskState.sliceByteRange(Buffer.from('abcdefghijklmnopqrstuvwxyz'), { length: 4, offset: 2 }).toString(), 'cdef');
    assert.strictEqual(taskState.initializationNeedsDecrypt({ uri: 'init.mp4', key: { method: 'AES-128', uri: 'k' } }), true);
    assert.strictEqual(taskState.initializationNeedsDecrypt({ uri: 'init.mp4', key: { method: 'SAMPLE-AES', uri: 'k' } }), false);
    assert.strictEqual(taskState.initializationNeedsDecrypt({ uri: 'init.mp4' }), false);
  });

  test('manual merge inserts the init that applies and does not rewrite segment bytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-order-'));
    try {
      fs.writeFileSync(path.join(dir, '000001.init.ts'), Buffer.from('init-a'));
      fs.writeFileSync(path.join(dir, '000001.ts'), Buffer.from('media-1'));
      fs.writeFileSync(path.join(dir, '000002.ts'), Buffer.from('media-2'));
      fs.writeFileSync(path.join(dir, '000003.init.ts'), Buffer.from('init-b'));
      fs.writeFileSync(path.join(dir, '000003.ts'), Buffer.from('media-3'));
      const onlyLater = taskState.orderFragmentFiles([
        path.join(dir, '000003.ts'),
        path.join(dir, '000002.ts')
      ], fs);
      assert.deepStrictEqual(onlyLater.map(file => path.basename(file)), [
        '000001.init.ts', '000002.ts', '000003.init.ts', '000003.ts'
      ]);
      const onlyLast = taskState.orderFragmentFiles([path.join(dir, '000003.ts')], fs);
      assert.deepStrictEqual(onlyLast.map(file => path.basename(file)), ['000003.init.ts', '000003.ts']);
      const head = taskState.orderFragmentFiles([
        path.join(dir, '000002.ts'),
        path.join(dir, '000001.ts')
      ], fs);
      assert.deepStrictEqual(head.map(file => path.basename(file)), ['000001.init.ts', '000001.ts', '000002.ts']);
      assert.strictEqual(fs.readFileSync(path.join(dir, '000001.ts')).toString(), 'media-1');
      const segment = Buffer.from('already-downloaded');
      const segPath = path.join(dir, '000004.ts');
      fs.writeFileSync(segPath, segment);
      assert.strictEqual(taskState.writeBytesIfAbsent(path.join(dir, '000004.init.ts'), Buffer.from('init-c'), fs), true);
      assert.strictEqual(taskState.writeBytesIfAbsent(path.join(dir, '000004.init.ts'), Buffer.from('other'), fs), false);
      assert.strictEqual(fs.readFileSync(path.join(dir, '000004.init.ts')).toString(), 'init-c');
      assert.deepStrictEqual(fs.readFileSync(segPath), segment);
      assert.throws(() => taskState.writeBytesIfAbsent(path.join(dir, '000005.init.ts'), Buffer.alloc(0), fs), /empty initialization segment/);
      assert.ok(!fs.existsSync(path.join(dir, '000005.init.ts')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aes-128 init segment uses the same key and sequence iv as a media segment', () => {
    const crypto = require('crypto');
    const hexKey = '00112233445566778899aabbccddeeff';
    const key = taskState.keyBufferFromMaterial(Buffer.from(hexKey, 'utf8'));
    assert.strictEqual(key.toString('hex'), hexKey);
    const iv = taskState.ivBufferFromSequence(6);
    assert.deepStrictEqual(iv, Buffer.from((6).toString(16).padStart(32, '0'), 'hex'));
    const plain = Buffer.from('initialization-segment!!');
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    assert.deepStrictEqual(taskState.decryptAesCbc(encrypted, 'AES-128', key, iv), plain);
    const override = taskState.keyIvFromOverride(hexKey + iv.toString('hex'), 0);
    assert.deepStrictEqual(override.key, key);
    assert.deepStrictEqual(override.iv, iv);
  });

  await testAsync('existing segment files are left untouched when the init segment is saved', async () => {
    const initSegment = require('../lib/init-segment');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-init-'));
    try {
      const segment = Buffer.from('segment-bytes-not-init');
      fs.writeFileSync(path.join(dir, '000001.ts'), segment);
      const init = Buffer.from('init-bytes');
      let fetches = 0;
      const segments = [{ uri: 'seg.m4s', duration: 6, map: { uri: 'init.m4s?cv=v1&ut=1&rp=p03' } }];
      const once = await initSegment.ensureInitializationSegments({
        dir: dir,
        playlistUrl: 'https://cdn.example/vod/index.m3u8?cv=v1',
        segments: segments,
        fs: fs,
        fetchBytes: async (uri) => {
          fetches += 1;
          assert.strictEqual(uri, 'https://cdn.example/vod/init.m4s?cv=v1&ut=1&rp=p03');
          return init;
        }
      });
      assert.strictEqual(once.downloaded, 1);
      assert.deepStrictEqual(fs.readFileSync(path.join(dir, '000001.ts')), segment);
      assert.deepStrictEqual(fs.readFileSync(path.join(dir, '000001.init.ts')), init);
      const again = await initSegment.ensureInitializationSegments({
        dir: dir,
        playlistUrl: 'https://cdn.example/vod/index.m3u8?cv=v1',
        segments: segments,
        fs: fs,
        fetchBytes: async () => {
          fetches += 1;
          return Buffer.from('replacement');
        }
      });
      assert.strictEqual(again.downloaded, 0);
      assert.strictEqual(fetches, 1);
      assert.deepStrictEqual(fs.readFileSync(path.join(dir, '000001.init.ts')), init);
      assert.deepStrictEqual(fs.readFileSync(path.join(dir, '000001.ts')), segment);
      const fileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-file-init-'));
      fs.writeFileSync(path.join(fileDir, 'init.mp4'), Buffer.from('0123456789abcdef'));
      const uri = taskState.resolveMediaUri('file:///' + path.join(fileDir, 'index.m3u8'), 'init.mp4?cv=1', '');
      const sliced = await initSegment.fetchResourceBytes(uri, { fs: fs, byterange: { length: 4, offset: 4 } });
      assert.strictEqual(sliced.toString(), '4567');
      fs.rmSync(fileDir, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('opening a folder still works after the task directory is removed', async () => {
    const save = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-open-'));
    const running = path.join(save, 'running');
    const kept = path.join(save, 'kept');
    const partDir = path.join(save, '名称_第01段');
    const partFile = path.join(save, '名称_第01段.mp4');
    const wholeFile = path.join(save, 'whole.mp4');
    const logs = path.join(save, 'logs');
    fs.mkdirSync(running);
    fs.mkdirSync(kept);
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(running, '000001.ts'), 'seg');
    fs.writeFileSync(path.join(running, 'partial.mp4'), 'partial');
    fs.writeFileSync(path.join(kept, '000001.ts'), 'seg');
    fs.writeFileSync(wholeFile, 'mp4');
    fs.writeFileSync(partFile, 'part');
    const calls = [];
    const shell = {
      openPath: async (target) => {
        calls.push(['open', target]);
        return '';
      },
      showItemInFolder: (target) => {
        calls.push(['show', target]);
      }
    };
    const logger = { error() {} };
    try {
      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder({
        dir: running,
        videopath: path.join(running, 'partial.mp4'),
        state: 'downloading'
      }, { fs, shell, logger }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(running)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder(logs, { fs, shell, logger }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(logs)]]);

      calls.length = 0;
      const videos = [
        { id: 11, dir: path.join(save, 'removed'), videopath: wholeFile, state: 'completed' },
        { id: 12, dir: kept, videopath: wholeFile, state: 'completed' },
        { id: 13, dir: partDir, videopath: partFile, state: 'completed', taskName: '名称_第01段' }
      ];
      assert.strictEqual(await openFolder.openFolder('11', { fs, shell, logger, videos }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(save)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder(12, { fs, shell, logger, videos }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(save)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder('13', { fs, shell, logger, videos }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(save)]]);

      calls.length = 0;
      const liveDir = path.join(save, 'live');
      fs.mkdirSync(liveDir);
      const liveFile = path.join(liveDir, 'live.mp4');
      fs.writeFileSync(liveFile, 'live');
      assert.strictEqual(await openFolder.openFolder({
        dir: liveDir,
        videopath: liveFile,
        state: 'completed'
      }, { fs, shell, logger }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(liveDir)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder(logs, { fs, shell, logger, videos }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(logs)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder({
        dir: path.join(save, 'missing-task'),
        videopath: path.join(save, 'missing.mp4'),
        state: 'completed'
      }, { fs, shell, logger }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(save)]]);

      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder({
        dir: path.join(save, 'no-parent', 'task'),
        videopath: path.join(save, 'no-parent', 'task.mp4'),
        state: 'completed'
      }, { fs, shell, logger }), false);
      assert.deepStrictEqual(calls, []);
    } finally {
      fs.rmSync(save, { recursive: true, force: true });
    }
  });

  await testAsync('openPath errors fall back without throwing when the folder cannot be listed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-open-fallback-'));
    fs.writeFileSync(path.join(dir, '000002.ts'), 'b');
    fs.writeFileSync(path.join(dir, '000001.ts'), 'a');
    const calls = [];
    const shell = {
      openPath: async () => 'busy',
      showItemInFolder: (target) => calls.push(target)
    };
    try {
      assert.strictEqual(await openFolder.openFolder(dir, { fs, shell, logger: { error() {} } }), true);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(path.dirname(calls[0]), path.normalize(dir));
      const denied = {
        existsSync: () => true,
        statSync: () => ({ isDirectory: () => true, isFile: () => false }),
        readdirSync: () => { throw new Error('denied'); }
      };
      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder(dir, {
        fs: denied,
        shell,
        logger: { error() {} }
      }), true);
      assert.deepStrictEqual(calls, [path.normalize(dir)]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function explorerFields(text) {
    const fields = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        if (quoted && text[i + 1] === '"') {
          current += '"';
          i += 1;
          continue;
        }
        quoted = !quoted;
        continue;
      }
      if (!quoted && (ch === ',' || ch === '=')) {
        fields.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    }
    fields.push(current.trim());
    return fields;
  }

  function assertExplorerOpensDirectory(command, expectedPath) {
    assert.strictEqual(path.win32.basename(command.file).toLowerCase(), 'explorer.exe');
    if (command.target != null) assert.strictEqual(command.target, expectedPath);
    assert.strictEqual(command.args.length, 1);
    assert.strictEqual(command.options.windowsVerbatimArguments, true);
    assert.strictEqual(command.options.windowsHide, false);
    assert.notStrictEqual(command.options.shell, true);
    const fields = explorerFields(command.args[0]);
    assert.deepStrictEqual(fields.map(field => field.replace(/[\\/]+$/, '')), [expectedPath.replace(/[\\/]+$/, '')]);
    assert.ok(/[\\/]$/.test(fields[0]), command.args[0]);
    const tail = command.args.join(' ');
    assert.ok(!/(^|[\s,])\/(e|select|root|separate)\b/i.test(tail), tail);
    assert.ok(!/\bexplore\b/i.test(tail), tail);
  }

  function fakeExplorerSpawn(mode) {
    const calls = [];
    function spawn(file, args, options) {
      const child = new EventEmitter();
      child.unref = () => {
        child.unrefed = true;
      };
      calls.push({ file, args, options, child });
      process.nextTick(() => {
        if (mode === 'error') child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        else child.emit('spawn');
      });
      return child;
    }
    return { spawn, calls };
  }

  test('windows explorer command opens the folder without the explore verb', () => {
    const samples = [
      ['I:\\Download\\M3U8Download', 'I:\\Download\\M3U8Download', '"I:\\Download\\M3U8Download\\"'],
      ['I:/Download/My Folder/', 'I:\\Download\\My Folder', '"I:\\Download\\My Folder\\"'],
      ['I:\\Download\\名称,第01段', 'I:\\Download\\名称,第01段', '"I:\\Download\\名称,第01段\\"'],
      ['I:\\Download\\a=b', 'I:\\Download\\a=b', '"I:\\Download\\a=b\\"'],
      ['I:\\', 'I:\\', '"I:\\"'],
      ['\\\\server\\share\\M3U8Download\\', '\\\\server\\share\\M3U8Download', '"\\\\server\\share\\M3U8Download\\"']
    ];
    samples.forEach(([input, expected, argument]) => {
      const command = openFolder.windowsExplorerCommand(input);
      assertExplorerOpensDirectory(command, expected);
      assert.strictEqual(command.args[0], argument);
    });
    assert.strictEqual(
      openFolder.windowsFileUrl('I:\\Download\\My Folder'),
      'file:///I:/Download/My%20Folder'
    );
    assert.strictEqual(
      openFolder.windowsFileUrl('I:\\Download\\名称,第01段'),
      'file:///I:/Download/' + encodeURIComponent('名称,第01段')
    );
    assert.strictEqual(openFolder.windowsFileUrl('\\\\server\\share\\dir'), 'file://server/share/dir');
  });

  await testAsync('Windows open uses explorer.exe for the same selected folder', async () => {
    const save = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-open-win-'));
    const running = path.join(save, 'running');
    const removed = path.join(save, 'removed');
    const wholeFile = path.join(save, 'whole.mp4');
    fs.mkdirSync(running);
    fs.writeFileSync(wholeFile, 'mp4');
    const launched = fakeExplorerSpawn('ok');
    const shell = {
      openPath: async () => {
        throw new Error('openPath uses the explore verb');
      },
      showItemInFolder: () => {
        throw new Error('showItemInFolder selects the parent');
      },
      openExternal: async () => {
        throw new Error('openExternal is only the fallback');
      }
    };
    const logger = { error() {} };
    const deps = { fs, shell, logger, platform: 'win32', spawn: launched.spawn };
    try {
      assert.strictEqual(await openFolder.openFolder({
        dir: running,
        videopath: path.join(running, 'partial.mp4'),
        state: 'downloading'
      }, deps), true);
      assert.strictEqual(launched.calls.length, 1);
      assertExplorerOpensDirectory(launched.calls[0], path.normalize(running));
      assert.strictEqual(launched.calls[0].child.unrefed, true);

      launched.calls.length = 0;
      assert.strictEqual(await openFolder.openFolder({
        dir: removed,
        videopath: wholeFile,
        state: 'completed'
      }, deps), true);
      assert.strictEqual(launched.calls.length, 1);
      assertExplorerOpensDirectory(launched.calls[0], path.normalize(save));

      launched.calls.length = 0;
      const winDir = 'I:\\Download\\M3U8Download';
      const winFs = {
        existsSync: (target) => target === winDir,
        statSync: () => ({ isDirectory: () => true, isFile: () => false })
      };
      assert.strictEqual(await openFolder.openFolder(winDir, {
        fs: winFs,
        shell,
        logger,
        platform: 'win32',
        spawn: launched.spawn
      }), true);
      assert.strictEqual(launched.calls[0].args[0], '"I:\\Download\\M3U8Download\\"');
      assertExplorerOpensDirectory(launched.calls[0], winDir);
    } finally {
      fs.rmSync(save, { recursive: true, force: true });
    }
  });

  await testAsync('Windows explorer failure does not fall back to select or explore', async () => {
    const winDir = 'I:\\Download\\My Folder';
    const fsLike = {
      existsSync: (target) => target === winDir,
      statSync: () => ({ isDirectory: () => true, isFile: () => false }),
      readdirSync: () => {
        throw new Error('readdir should not run');
      }
    };
    const launched = fakeExplorerSpawn('error');
    const external = [];
    const shell = {
      openPath: async () => {
        throw new Error('openPath uses the explore verb');
      },
      showItemInFolder: () => {
        throw new Error('showItemInFolder selects the parent');
      },
      openExternal: async (url) => {
        external.push(url);
      }
    };
    try {
      assert.strictEqual(await openFolder.openFolder(winDir, {
        fs: fsLike,
        shell,
        logger: { error() {} },
        platform: 'win32',
        spawn: launched.spawn
      }), true);
      assert.deepStrictEqual(external, ['file:///I:/Download/My%20Folder']);
      external.length = 0;
      assert.strictEqual(await openFolder.openFolder(winDir, {
        fs: fsLike,
        shell: {
          openPath: shell.openPath,
          showItemInFolder: shell.showItemInFolder,
          openExternal: async () => {
            throw new Error('no handler');
          }
        },
        logger: { error() {} },
        platform: 'win32',
        spawn: () => {
          throw new Error('spawn blocked');
        }
      }), false);
    } finally {
      external.length = 0;
    }
  });

  await testAsync('macOS and Linux still open folders with shell.openPath', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-open-posix-'));
    const calls = [];
    const shell = {
      openPath: async (target) => {
        calls.push(['open', target]);
        return '';
      },
      showItemInFolder: (target) => {
        calls.push(['show', target]);
      }
    };
    const spawn = () => {
      throw new Error('spawn should not be used');
    };
    try {
      assert.strictEqual(await openFolder.openFolder(dir, {
        fs, shell, logger: { error() {} }, platform: 'darwin', spawn
      }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(dir)]]);
      calls.length = 0;
      assert.strictEqual(await openFolder.openFolder(dir, {
        fs, shell, logger: { error() {} }, platform: 'linux', spawn
      }), true);
      assert.deepStrictEqual(calls, [['open', path.normalize(dir)]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('restored tasks are idle and can be started once', async () => {
    const registry = taskState.createRunRegistry();
    registry.initIdle(11);
    assert.strictEqual(registry.isRunning(11), false);
    assert.notStrictEqual(registry.globalCond[11], null);
    const run = registry.begin(11);
    assert.strictEqual(registry.isRunning(11), true);
    await run.prev;
    assert.strictEqual(run.isActive(), true);
    registry.stop(11);
    assert.strictEqual(run.isActive(), false);
    run.finish();
  });

  if (failed) {
    console.error(failed + ' test(s) failed');
    process.exit(1);
  }
  console.log('all unit tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
