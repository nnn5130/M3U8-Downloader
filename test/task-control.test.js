const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const winston = require('winston');
const taskState = require('../lib/task-state');
const updateCheck = require('../lib/update-check');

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
