const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const selfUpdate = require('../lib/self-update');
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
    const result = await fn();
    if (result === 'skip') console.log('skip - ' + name);
    else console.log('ok - ' + name);
  } catch (error) {
    failed++;
    console.error('not ok - ' + name);
    console.error(error && error.stack || error);
  }
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  files.forEach(file => {
    const name = Buffer.from(file.name, 'utf8');
    const data = file.data || Buffer.alloc(0);
    const method = file.method === 0 ? 0 : 8;
    const compressed = method === 0 ? data : zlib.deflateRawSync(data);
    const crc = selfUpdate.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, compressed]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(file.symlink ? ((3 << 8) | 20) : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    if (file.symlink) central.writeUInt32LE((0o120777 * 0x10000) >>> 0, 38);
    centrals.push(Buffer.concat([central, name]));
    locals.push(localRecord);
    offset += localRecord.length;
  });
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([centralBuf, eocd]));
}

function appZip(exeText, extra) {
  return makeZip([
    { name: 'M3U8-Downloader.exe', data: Buffer.from(exeText) },
    { name: 'resources/app.asar', data: Buffer.from('new-asar-' + exeText) },
    { name: 'resources/fresh.txt', data: Buffer.from('fresh-' + exeText) }
  ].concat(extra || []));
}

function createLayout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-self-update-'));
  const install = path.join(root, 'app-install');
  const userData = path.join(root, 'user-settings');
  fs.mkdirSync(path.join(install, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(install, 'M3U8-Downloader.exe'), 'old-exe');
  fs.writeFileSync(path.join(install, 'resources', 'app.asar'), 'old-asar');
  fs.writeFileSync(path.join(install, 'old-only.txt'), 'old-only');
  const config = Buffer.from('{"SaveVideoDir":"D:\\\\Videos","keep":1}');
  const videos = Buffer.from('[{"id":7,"taskName":"keep-me","state":"stopped"}]');
  const log = Buffer.from('log-line-keep');
  fs.writeFileSync(path.join(userData, 'config.json'), config);
  fs.writeFileSync(path.join(userData, 'config_videos.json'), videos);
  fs.writeFileSync(path.join(userData, 'logs', 'all.log'), log);
  fs.mkdirSync(install + '.__old-not');
  fs.writeFileSync(path.join(install + '.__old-not', 'marker.txt'), 'leave-me');
  return { root: root, install: install, userData: userData, config: config, videos: videos, log: log };
}

function assertKept(fix) {
  assert.deepStrictEqual(fs.readFileSync(path.join(fix.userData, 'config.json')), fix.config);
  assert.deepStrictEqual(fs.readFileSync(path.join(fix.userData, 'config_videos.json')), fix.videos);
  assert.deepStrictEqual(fs.readFileSync(path.join(fix.userData, 'logs', 'all.log')), fix.log);
  assert.strictEqual(fs.readFileSync(path.join(fix.install + '.__old-not', 'marker.txt')).toString(), 'leave-me');
}

function assertOldInstall(fix) {
  assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'old-exe');
  assert.strictEqual(fs.readFileSync(path.join(fix.install, 'old-only.txt')).toString(), 'old-only');
  assert.strictEqual(fs.readFileSync(path.join(fix.install, 'resources', 'app.asar')).toString(), 'old-asar');
  assert.ok(!fs.existsSync(fix.install + '.__new'));
  assert.ok(!fs.existsSync(fix.install + '.__old'));
  assert.ok(!fs.existsSync(fix.install + '.__extract'));
  assert.ok(!fs.existsSync(fix.install + '.__broken'));
}

function releaseJson(version, zip, downloadUrl, extraAssets) {
  return JSON.stringify({
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    assets: [{
      name: 'M3U8-Downloader-win_x64-' + version + '.zip',
      browser_download_url: downloadUrl,
      size: zip.length
    }].concat(extraAssets || [])
  });
}

function createTransport() {
  const agent = new http.Agent({ keepAlive: false });
  const hits = [];
  function stream(url) {
    hits.push(url);
    const { PassThrough } = require('stream');
    const out = new PassThrough();
    const req = http.get(url, { agent: agent }, (res) => {
      if (res.statusCode >= 400) {
        res.resume();
        out.destroy(Object.assign(new Error('status ' + res.statusCode), { code: 'ECONNRESET' }));
        return;
      }
      res.on('error', (error) => out.destroy(error));
      res.pipe(out);
    });
    req.on('error', (error) => out.destroy(error));
    return out;
  }
  function got(url) {
    hits.push(url);
    return new Promise((resolve, reject) => {
      const req = http.get(url, { agent: agent }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          if (res.statusCode >= 400) {
            reject(Object.assign(new Error('status ' + res.statusCode), { code: 'DOWNLOAD' }));
            return;
          }
          resolve({ statusCode: res.statusCode, body: body.toString('utf8') });
        });
      });
      req.on('error', reject);
    });
  }
  got.stream = stream;
  got.hits = hits;
  got.agent = agent;
  return got;
}

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const transport = createTransport();
  return {
    base: base,
    transport: transport,
    close: async () => {
      transport.agent.destroy();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function allowLocal(url) {
  return String(url).startsWith('http://127.0.0.1:');
}

function offerArgs(fix, session, extra) {
  const asked = [];
  const noted = [];
  const progress = [];
  const args = Object.assign({
    localVersion: '2.0.8',
    installDir: fix.install,
    userDataDir: fix.userData,
    exeName: 'M3U8-Downloader.exe',
    fs: fs,
    state: session,
    applyMode: 'now',
    allowDownloadUrl: allowLocal,
    pid: 424242,
    ask: async (message) => {
      asked.push(message);
      return true;
    },
    notify: (message) => noted.push(message),
    onProgress: (value) => progress.push(value)
  }, extra || {});
  args.asked = asked;
  args.noted = noted;
  args.progress = progress;
  return args;
}

function bindFs(renameSync) {
  return {
    existsSync: fs.existsSync.bind(fs),
    statSync: fs.statSync.bind(fs),
    renameSync: renameSync,
    rmSync: fs.rmSync.bind(fs),
    unlinkSync: fs.unlinkSync.bind(fs),
    mkdirSync: fs.mkdirSync.bind(fs),
    writeFileSync: fs.writeFileSync.bind(fs),
    readFileSync: fs.readFileSync.bind(fs),
    readdirSync: fs.readdirSync.bind(fs),
    createWriteStream: fs.createWriteStream.bind(fs)
  };
}

function stageDir(install) {
  return path.resolve(install) + '.__new';
}

test('release source stays on this repository', () => {
  assert.strictEqual(require('../package.json').version, '2.0.8');
  assert.strictEqual(selfUpdate.LATEST_RELEASE_URL, 'https://api.github.com/repos/nnn5130/M3U8-Downloader/releases/latest');
  assert.ok(selfUpdate.LATEST_RELEASE_URL.indexOf('heisir') < 0);
  assert.deepStrictEqual(updateCheck.DEFAULT_UPDATE_URLS, [
    'https://raw.githubusercontent.com/nnn5130/M3U8-Downloader/master/package.json'
  ]);
  assert.strictEqual(selfUpdate.expectedZipName('2.0.9'), 'M3U8-Downloader-win_x64-2.0.9.zip');
  assert.strictEqual(selfUpdate.normalizeVersion('v2.0.9'), '2.0.9');
  assert.strictEqual(selfUpdate.normalizeVersion('2.0.9'), '2.0.9');
  assert.strictEqual(selfUpdate.normalizeVersion('v2.0.9-beta'), null);
  const official = 'https://github.com/nnn5130/M3U8-Downloader/releases/download/v2.0.9/M3U8-Downloader-win_x64-2.0.9.zip';
  assert.strictEqual(selfUpdate.isOfficialDownloadUrl(official), true);
  assert.strictEqual(selfUpdate.isOfficialDownloadUrl('https://tools.heisir.cn/HLSDownload/a.zip'), false);
  assert.strictEqual(selfUpdate.isOfficialDownloadUrl('https://github.com/HeiSir2014/M3U8-Downloader/releases/download/v2.0.9/a.zip'), false);
  assert.strictEqual(selfUpdate.isOfficialDownloadUrl('http://github.com/nnn5130/M3U8-Downloader/releases/download/v2.0.9/a.zip'), false);
  selfUpdate.assertOfficialRedirect('https://release-assets.githubusercontent.com/github-production-release-asset/1/abc');
  selfUpdate.assertOfficialRedirect(official);
  assert.throws(() => selfUpdate.assertOfficialRedirect('https://tools.heisir.cn/a.zip'), /refusing/);
  assert.throws(() => selfUpdate.assertOfficialRedirect('https://github.com/HeiSir2014/M3U8-Downloader/releases/download/v1/a.zip'), /refusing/);
  const release = selfUpdate.parseLatestRelease(JSON.stringify({
    tag_name: 'v2.0.9',
    assets: [
      { name: 'M3U8-Downloader-win_x64-2.0.9.exe', browser_download_url: official.replace('.zip', '.exe'), size: 3 },
      { name: 'M3U8-Downloader-win_x64-2.0.9.zip', browser_download_url: official, size: 9 }
    ]
  }));
  assert.strictEqual(release.version, '2.0.9');
  assert.strictEqual(selfUpdate.selectWindowsZipAsset(release).name, 'M3U8-Downloader-win_x64-2.0.9.zip');
  assert.strictEqual(selfUpdate.parseLatestRelease('{"tag_name":"v2.0.9","prerelease":true,"assets":[]}'), null);
  assert.strictEqual(selfUpdate.parseLatestRelease('<html>blocked</html>'), null);
  assert.strictEqual(selfUpdate.selectWindowsZipAsset(selfUpdate.parseLatestRelease(JSON.stringify({
    tag_name: 'v2.0.9',
    assets: [{ name: 'M3U8-Downloader-win_x64-2.0.9.zip', browser_download_url: 'https://tools.heisir.cn/a.zip', size: 4 }]
  }))), null);
  assert.strictEqual(selfUpdate.canReplaceInstall({ platform: 'win32', packaged: true, execPath: 'D:\\Programs\\M3U8-Downloader\\M3U8-Downloader.exe' }), true);
  assert.strictEqual(selfUpdate.canReplaceInstall({ platform: 'win32', packaged: false, execPath: 'D:\\electron.exe' }), false);
  assert.strictEqual(selfUpdate.canReplaceInstall({ platform: 'linux', packaged: true, execPath: '/usr/bin/app' }), false);
  assert.strictEqual(selfUpdate.canReplaceInstall({ platform: 'darwin', packaged: true, execPath: '/App.exe' }), false);
  assert.strictEqual(selfUpdate.assessInstallSafety('/', '/tmp/userdata').ok, false);
  assert.strictEqual(selfUpdate.assessInstallSafety('/tmp/app-install', '/tmp/app-install/user-settings').ok, false);
  assert.strictEqual(selfUpdate.assessInstallSafety('/tmp/app-install', '/tmp/app-install-data').ok, true);
  assert.strictEqual(selfUpdate.updatePrompt('2.0.9'), '检测到新版本(2.0.9)，是否现在升级？将下载并替换当前安装目录中的程序文件，设置和下载记录会保留。应用会退出并自动重新打开。');
});

test('stored and deflated zip entries round-trip and reject symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-zip-'));
  try {
    const zip = makeZip([
      { name: 'M3U8-Downloader.exe', data: Buffer.from('exe-bytes'), method: 0 },
      { name: 'resources/app.asar', data: Buffer.from('asar-bytes') }
    ]);
    selfUpdate.extractZip(zip, dir, fs);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'M3U8-Downloader.exe')).toString(), 'exe-bytes');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'resources', 'app.asar')).toString(), 'asar-bytes');
    const linkZip = makeZip([
      { name: 'M3U8-Downloader.exe', data: Buffer.from('target'), symlink: true }
    ]);
    assert.throws(() => selfUpdate.extractZip(linkZip, dir, fs), (error) => error.code === 'CORRUPT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updater refuses to delete user data or the install directory itself', () => {
  const fix = createLayout();
  try {
    assert.throws(() => selfUpdate.safeRemove(fs, path.join(fix.userData, 'config.json')), /refusing/);
    assert.throws(() => selfUpdate.safeRemove(fs, fix.install), /refusing/);
    assertKept(fix);
    assertOldInstall(fix);
    const overlapped = path.join(fix.install, 'user-settings');
    fs.mkdirSync(overlapped);
    fs.writeFileSync(path.join(overlapped, 'config.json'), 'secret');
    assert.strictEqual(selfUpdate.recoverInstallDir({
      installDir: fix.install,
      userDataDir: overlapped,
      exeName: 'M3U8-Downloader.exe',
      fs: fs
    }).action, 'unsafe');
    assert.strictEqual(fs.readFileSync(path.join(overlapped, 'config.json')).toString(), 'secret');
    assertOldInstall(fix);
  } finally {
    fs.rmSync(fix.root, { recursive: true, force: true });
  }
});

test('startup recovery restores a moved install and does not touch settings', () => {
  const fix = createLayout();
  try {
    const backup = path.resolve(fix.install) + '.__old';
    fs.renameSync(fix.install, backup);
    assert.strictEqual(selfUpdate.recoverInstallDir({
      installDir: fix.install,
      userDataDir: fix.userData,
      exeName: 'M3U8-Downloader.exe',
      fs: fs
    }).action, 'restored');
    assertOldInstall(fix);
    assertKept(fix);
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, 'M3U8-Downloader.exe'), 'stale-backup');
    fs.writeFileSync(path.join(backup, 'extra.txt'), 'stale');
    assert.strictEqual(selfUpdate.recoverInstallDir({
      installDir: fix.install,
      userDataDir: fix.userData,
      exeName: 'M3U8-Downloader.exe',
      fs: fs
    }).action, 'cleaned');
    assert.ok(!fs.existsSync(backup));
    assertOldInstall(fix);
    assertKept(fix);
  } finally {
    fs.rmSync(fix.root, { recursive: true, force: true });
  }
});

test('a failed second rename rolls back and a failed rollback can be recovered', () => {
  const fix = createLayout();
  try {
    const staging = stageDir(fix.install);
    fs.mkdirSync(path.join(staging, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'M3U8-Downloader.exe'), 'new-exe');
    fs.writeFileSync(path.join(staging, 'fresh.txt'), 'fresh');
    let calls = 0;
    const wrapped = bindFs((from, to) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('disk full'), { code: 'REPLACE' });
      return fs.renameSync(from, to);
    });
    let error = null;
    try {
      selfUpdate.replaceInstallTree({
        installDir: fix.install,
        userDataDir: fix.userData,
        exeName: 'M3U8-Downloader.exe',
        fs: wrapped
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.ok(!error.rollbackFailed);
    assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'old-exe');
    assert.strictEqual(fs.readFileSync(path.join(fix.install, 'old-only.txt')).toString(), 'old-only');
    assert.ok(!fs.existsSync(path.join(fix.install, 'fresh.txt')));
    assert.ok(!fs.existsSync(path.resolve(fix.install) + '.__old'));
    assert.strictEqual(fs.readFileSync(path.join(staging, 'fresh.txt')).toString(), 'fresh');
    assertKept(fix);

    calls = 0;
    const broken = bindFs((from, to) => {
      calls += 1;
      if (calls === 2 || calls === 3) throw Object.assign(new Error('disk full'), { code: 'REPLACE' });
      return fs.renameSync(from, to);
    });
    error = null;
    try {
      selfUpdate.replaceInstallTree({
        installDir: fix.install,
        userDataDir: fix.userData,
        exeName: 'M3U8-Downloader.exe',
        fs: broken
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error && error.rollbackFailed);
    const backup = path.resolve(fix.install) + '.__old';
    assert.ok(!fs.existsSync(fix.install));
    assert.strictEqual(fs.readFileSync(path.join(backup, 'M3U8-Downloader.exe')).toString(), 'old-exe');
    assert.ok(!fs.existsSync(path.join(backup, 'fresh.txt')));
    assertKept(fix);
    assert.strictEqual(selfUpdate.recoverInstallDir({
      installDir: fix.install,
      userDataDir: fix.userData,
      exeName: 'M3U8-Downloader.exe',
      fs: fs
    }).action, 'restored');
    fs.rmSync(staging, { recursive: true, force: true });
    assertOldInstall(fix);
    assertKept(fix);
  } finally {
    fs.rmSync(fix.root, { recursive: true, force: true });
  }
});

async function main() {
  await testAsync('newer release is offered, declining leaves the install untouched', async () => {
    const fix = createLayout();
    const zip = appZip('new-exe');
    const session = { declinedVersion: null, busy: false };
    let version = '2.0.9';
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        const download = endpoint.base + '/M3U8-Downloader-win_x64-' + version + '.zip';
        res.end(releaseJson(version, zip, download, [
          { name: 'M3U8-Downloader-win_x64-' + version + '.exe', browser_download_url: endpoint.base + '/setup.exe', size: 4 }
        ]));
        return;
      }
      res.statusCode = 500;
      res.end('should-not-download');
    });
    try {
      const args = offerArgs(fix, session, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest',
        ask: async (message) => {
          args.asked.push(message);
          return false;
        }
      });
      const declined = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(declined.action, 'declined');
      assert.strictEqual(args.asked.length, 1);
      assert.strictEqual(args.asked[0], selfUpdate.updatePrompt('2.0.9'));
      assert.deepStrictEqual(args.noted, []);
      assert.ok(endpoint.transport.hits.every(url => url.indexOf('.zip') < 0));
      assertOldInstall(fix);
      assertKept(fix);
      const again = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(again.action, 'none');
      assert.strictEqual(again.reason, 'declined');
      assert.strictEqual(args.asked.length, 1);
      version = '2.1.0';
      const next = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, session, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest',
        ask: async (message) => {
          args.asked.push(message);
          return false;
        },
        notify: args.notify
      }));
      assert.strictEqual(next.action, 'declined');
      assert.ok(args.asked[args.asked.length - 1].indexOf('2.1.0') >= 0);
      assertOldInstall(fix);
      assertKept(fix);
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('accepting a newer zip replaces the temp install and keeps settings', async () => {
    const fix = createLayout();
    const zip = appZip('new-exe');
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        res.end(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip', [
          { name: 'M3U8-Downloader-win_x64-2.0.9.exe', browser_download_url: endpoint.base + '/setup.exe', size: 8 },
          { name: 'M3U8-Downloader-win_x64-2.0.9.zip.blockmap', browser_download_url: endpoint.base + '/block.map', size: 2 }
        ]));
        return;
      }
      if (req.url.indexOf('M3U8-Downloader-win_x64-2.0.9.zip') >= 0) {
        res.end(zip);
        return;
      }
      res.statusCode = 404;
      res.end('missing');
    });
    try {
      const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest'
      });
      const outcome = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(outcome.action, 'applied');
      assert.strictEqual(outcome.version, '2.0.9');
      assert.strictEqual(args.asked[0], selfUpdate.updatePrompt('2.0.9'));
      assert.deepStrictEqual(args.noted, []);
      assert.ok(args.progress.indexOf(1) >= 0);
      assert.ok(args.progress.indexOf(-1) >= 0);
      assert.ok(endpoint.transport.hits.some(url => url.indexOf('.zip') >= 0));
      assert.ok(endpoint.transport.hits.every(url => url.indexOf('setup.exe') < 0));
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'new-exe');
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'resources', 'app.asar')).toString(), 'new-asar-new-exe');
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'resources', 'fresh.txt')).toString(), 'fresh-new-exe');
      assert.ok(!fs.existsSync(path.join(fix.install, 'old-only.txt')));
      assert.ok(!fs.existsSync(fix.install + '.__new'));
      assert.ok(!fs.existsSync(fix.install + '.__old'));
      assert.ok(!fs.existsSync(fix.install + '.__extract'));
      assertKept(fix);
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('a zip that wraps one folder is accepted', async () => {
    const fix = createLayout();
    const zip = makeZip([
      { name: 'M3U8-Downloader/M3U8-Downloader.exe', data: Buffer.from('wrapped-exe') },
      { name: 'M3U8-Downloader/resources/app.asar', data: Buffer.from('wrapped-asar') },
      { name: '__MACOSX/._junk', data: Buffer.from('junk') }
    ]);
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        res.end(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
        return;
      }
      res.end(zip);
    });
    try {
      const outcome = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest'
      }));
      assert.strictEqual(outcome.action, 'applied');
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'wrapped-exe');
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'resources', 'app.asar')).toString(), 'wrapped-asar');
      assert.ok(!fs.existsSync(path.join(fix.install, '__MACOSX')));
      assertKept(fix);
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('missing asset, network failure, and a non-github url stay quiet', async () => {
    const fix = createLayout();
    const endpoint = await serve((req, res) => {
      const payload = {
        tag_name: 'v2.0.9',
        assets: [
          { name: 'M3U8-Downloader-win_x64-2.0.9.exe', browser_download_url: endpoint.base + '/setup.exe', size: 4 },
          { name: 'M3U8-Downloader-win-x64-2.0.9.zip', browser_download_url: endpoint.base + '/wrong-name.zip', size: 4 }
        ]
      };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(payload));
    });
    try {
      const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest'
      });
      const missing = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(missing.action, 'none');
      assert.strictEqual(missing.reason, 'no-asset');
      assert.deepStrictEqual(args.asked, []);
      assert.deepStrictEqual(args.noted, []);
      assertOldInstall(fix);

      const offline = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: async () => { throw new Error('offline'); },
        releaseUrl: 'http://127.0.0.1:9/releases/latest'
      }));
      assert.strictEqual(offline.action, 'none');
      assert.strictEqual(offline.reason, 'unavailable');
      assertOldInstall(fix);

      let streamed = false;
      const foreign = async () => ({
        body: JSON.stringify({
          tag_name: 'v2.0.9',
          assets: [{
            name: 'M3U8-Downloader-win_x64-2.0.9.zip',
            browser_download_url: 'https://tools.heisir.cn/M3U8-Downloader-win_x64-2.0.9.zip',
            size: 4
          }]
        })
      });
      foreign.stream = () => { streamed = true; throw new Error('downloaded'); };
      const rejected = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: foreign,
        allowDownloadUrl: undefined
      }));
      assert.strictEqual(rejected.reason, 'no-asset');
      assert.strictEqual(streamed, false);
      assertOldInstall(fix);
      assertKept(fix);

      const same = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: async () => ({ body: JSON.stringify({ tag_name: 'v2.0.8', assets: [] }) }),
        releaseUrl: 'https://api.github.com/repos/nnn5130/M3U8-Downloader/releases/latest'
      }));
      assert.strictEqual(same.reason, 'current');
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('default check reads only this repo release api', async () => {
    const fix = createLayout();
    const urls = [];
    const got = async (url) => {
      urls.push(String(url));
      throw new Error('offline');
    };
    try {
      const outcome = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: got,
        allowDownloadUrl: undefined,
        releaseUrl: undefined
      }));
      assert.strictEqual(outcome.reason, 'unavailable');
      assert.deepStrictEqual(urls, [selfUpdate.LATEST_RELEASE_URL]);
      assertOldInstall(fix);
    } finally {
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('corrupt zip, truncated download, and zip slip leave the install unchanged', async () => {
    const cases = [
      {
        name: 'random',
        body: Buffer.from('<html>not a zip</html>'),
        size: Buffer.from('<html>not a zip</html>').length,
        reason: 'corrupt',
        message: selfUpdate.failureMessage('corrupt')
      },
      {
        name: 'truncated',
        body: appZip('new-exe').subarray(0, 40),
        reason: 'corrupt',
        message: selfUpdate.failureMessage('corrupt')
      },
      {
        name: 'crc',
        body: (() => {
          const zip = makeZip([{ name: 'M3U8-Downloader.exe', data: Buffer.from('correct-exe-bytes'), method: 0 }]);
          const flipped = Buffer.from(zip);
          const nameLen = Buffer.from('M3U8-Downloader.exe').length;
          flipped[30 + nameLen + 2] ^= 0xff;
          return flipped;
        })(),
        reason: 'corrupt',
        message: selfUpdate.failureMessage('corrupt')
      },
      {
        name: 'no-exe',
        body: makeZip([{ name: 'readme.txt', data: Buffer.from('hello') }]),
        reason: 'no-exe',
        message: selfUpdate.failureMessage('no-exe')
      }
    ];
    for (let i = 0; i < cases.length; i++) {
      const item = cases[i];
      const body = item.body;
      const fix = createLayout();
      const endpoint = await serve((req, res) => {
        if (req.url.indexOf('releases') >= 0) {
          const published = Buffer.isBuffer(body) ? body : Buffer.from(body);
          res.end(releaseJson('2.0.9', { length: item.size || published.length }, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
          return;
        }
        res.end(body);
      });
      try {
        const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
          got: endpoint.transport,
          releaseUrl: endpoint.base + '/releases/latest'
        });
        const outcome = await selfUpdate.offerWindowsZipUpdate(args);
        assert.strictEqual(outcome.action, 'failed', item.name);
        assert.strictEqual(outcome.reason, item.reason, item.name);
        assert.deepStrictEqual(args.noted, [item.message], item.name);
        assertOldInstall(fix);
        assertKept(fix);
      } finally {
        await endpoint.close();
        fs.rmSync(fix.root, { recursive: true, force: true });
      }
    }

    const fix = createLayout();
    const slipOutside = path.join(os.tmpdir(), 'm3u8-zipslip-' + process.pid + '.txt');
    const zip = makeZip([
      { name: '../app-install/old-only.txt', data: Buffer.from('pwned') },
      { name: '../user-settings/config.json', data: Buffer.from('pwned') },
      { name: slipOutside, data: Buffer.from('pwned') },
      { name: 'M3U8-Downloader.exe', data: Buffer.from('new-exe') }
    ]);
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        res.end(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
        return;
      }
      res.end(zip);
    });
    try {
      const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest'
      });
      const outcome = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(outcome.action, 'failed');
      assert.strictEqual(outcome.reason, 'corrupt');
      assert.deepStrictEqual(args.noted, [selfUpdate.failureMessage('corrupt')]);
      assertOldInstall(fix);
      assertKept(fix);
      assert.ok(!fs.existsSync(slipOutside));
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
      fs.rmSync(slipOutside, { force: true });
    }
  });

  await testAsync('a short download is rejected before the install changes', async () => {
    const fix = createLayout();
    const zip = appZip('new-exe');
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        const body = JSON.parse(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
        body.assets[0].size = zip.length + 50;
        res.end(JSON.stringify(body));
        return;
      }
      if (req.url.indexOf('.zip') >= 0) {
        res.statusCode = 404;
        res.end('gone');
        return;
      }
      res.end(zip);
    });
    try {
      const mismatch = JSON.parse(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
      mismatch.assets[0].size = zip.length + 50;
      const endpoint2 = await serve((req, res) => {
        if (req.url.indexOf('releases') >= 0) {
          res.end(JSON.stringify(mismatch));
          return;
        }
        res.end(zip);
      });
      try {
        const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
          got: endpoint2.transport,
          releaseUrl: endpoint2.base + '/releases/latest'
        });
        const outcome = await selfUpdate.offerWindowsZipUpdate(args);
        assert.strictEqual(outcome.reason, 'download');
        assert.deepStrictEqual(args.noted, [selfUpdate.failureMessage('download')]);
        assertOldInstall(fix);
        assertKept(fix);
      } finally {
        await endpoint2.close();
      }

      const missingZip = await selfUpdate.offerWindowsZipUpdate(offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest'
      }));
      assert.strictEqual(missingZip.reason, 'download');
      assertOldInstall(fix);
      assertKept(fix);
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('helper mode asks, stages the new tree, and the swap plan replaces files after exit', async () => {
    const fix = createLayout();
    const zip = appZip('helper-exe');
    const endpoint = await serve((req, res) => {
      if (req.url.indexOf('releases') >= 0) {
        res.end(releaseJson('2.0.9', zip, endpoint.base + '/M3U8-Downloader-win_x64-2.0.9.zip'));
        return;
      }
      res.end(zip);
    });
    const spawned = [];
    try {
      const args = offerArgs(fix, { declinedVersion: null, busy: false }, {
        got: endpoint.transport,
        releaseUrl: endpoint.base + '/releases/latest',
        applyMode: 'helper',
        spawnHelper: (scriptPath) => spawned.push(scriptPath)
      });
      const outcome = await selfUpdate.offerWindowsZipUpdate(args);
      assert.strictEqual(outcome.action, 'exit');
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0], outcome.scriptPath);
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'old-exe');
      assert.strictEqual(fs.readFileSync(path.join(stageDir(fix.install), 'M3U8-Downloader.exe')).toString(), 'helper-exe');
      const script = fs.readFileSync(outcome.scriptPath, 'utf8');
      const wait = script.indexOf('# step-wait');
      const moveInstall = script.indexOf('# step-move-install');
      const moveStaging = script.indexOf('# step-move-staging');
      const rollback = script.indexOf('# step-rollback');
      const start = script.indexOf('# step-start');
      const removeBackup = script.indexOf('# step-remove-backup');
      assert.ok(wait >= 0 && wait < moveInstall && moveInstall < moveStaging && moveStaging < rollback && rollback < start && start < removeBackup);
      assert.ok(script.indexOf(path.resolve(fix.install)) >= 0);
      assert.ok(script.indexOf(fix.userData) < 0);
      assert.ok(script.indexOf('Start-Process') >= 0);
      assert.ok(script.indexOf('Restore-Backup') >= 0);
      assert.ok(script.indexOf('$pidToWait = 424242') >= 0);
      assert.ok(script.indexOf('m3u8-update-ready-') >= 0);
      assert.ok(script.indexOf('m3u8-update-cancel-') < moveInstall);
      assertKept(fix);

      selfUpdate.replaceInstallTree({
        installDir: fix.install,
        userDataDir: fix.userData,
        exeName: 'M3U8-Downloader.exe',
        fs: fs
      });
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'M3U8-Downloader.exe')).toString(), 'helper-exe');
      assert.ok(!fs.existsSync(path.join(fix.install, 'old-only.txt')));
      assert.ok(!fs.existsSync(stageDir(fix.install)));
      assert.ok(!fs.existsSync(path.resolve(fix.install) + '.__old'));
      assertKept(fix);
      fs.rmSync(outcome.scriptPath, { force: true });
    } finally {
      await endpoint.close();
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  await testAsync('powershell helper replaces a temp install when pwsh is available', async () => {
    let bin = '';
    for (const candidate of ['pwsh', 'powershell']) {
      try {
        execFileSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 15000 });
        bin = candidate;
        break;
      } catch (error) {
        bin = '';
      }
    }
    if (!bin) return 'skip';
    const fix = createLayout();
    const staging = stageDir(fix.install);
    fs.mkdirSync(path.join(staging, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'M3U8-Downloader.exe'), '#!/bin/sh\necho started > "$(dirname "$0")/started.txt"\n');
    fs.chmodSync(path.join(staging, 'M3U8-Downloader.exe'), 0o755);
    fs.writeFileSync(path.join(staging, 'resources', 'app.asar'), 'pwsh-asar');
    const scriptPath = path.join(fix.root, 'apply.ps1');
    fs.writeFileSync(scriptPath, selfUpdate.renderApplyScript({
      installDir: fix.install,
      exeName: 'M3U8-Downloader.exe',
      pid: 2147483001
    }));
    try {
      execFileSync(bin, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
        timeout: 20000,
        stdio: 'pipe'
      });
      assert.strictEqual(fs.readFileSync(path.join(fix.install, 'resources', 'app.asar')).toString(), 'pwsh-asar');
      assert.ok(!fs.existsSync(path.join(fix.install, 'old-only.txt')));
      assert.ok(!fs.existsSync(staging));
      assert.ok(!fs.existsSync(path.resolve(fix.install) + '.__old'));
      assertKept(fix);
      if (!fs.existsSync(path.join(fix.install, 'started.txt'))) {
        console.log('note - pwsh swapped the directory; relaunch of the exe was not observed');
      }
    } finally {
      fs.rmSync(fix.root, { recursive: true, force: true });
    }
  });

  test('launch helper uses powershell and does not receive the settings directory', () => {
    const seen = [];
    const child = selfUpdate.launchWindowsHelper((program, args, options) => {
      seen.push({ program: program, args: args, options: options });
      return { unref() {} };
    }, '/tmp/apply.ps1');
    assert.ok(child);
    assert.strictEqual(seen[0].args[0], '-NoProfile');
    assert.ok(seen[0].args.indexOf('-ExecutionPolicy') >= 0);
    assert.ok(seen[0].args.indexOf('Bypass') >= 0);
    assert.ok(seen[0].args.indexOf('/tmp/apply.ps1') >= 0);
    assert.strictEqual(seen[0].options.detached, true);
    assert.strictEqual(seen[0].options.stdio, 'ignore');
    const quoted = selfUpdate.renderApplyScript({
      installDir: "/tmp/My Programs/a'b",
      exeName: 'M3U8-Downloader.exe',
      pid: 42
    });
    assert.ok(quoted.indexOf("'/tmp/My Programs/a''b'") >= 0);
    assert.ok(quoted.indexOf('user-settings') < 0);
  });

  if (failed) {
    console.error(failed + ' test(s) failed');
    process.exit(1);
  }
  console.log('all self-update tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
