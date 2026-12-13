const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const { isNewerVersion } = require('./update-check');

// 打包后的 Windows zip 把 M3U8-Downloader.exe 放在安装目录根上。
// 程序正在运行时这个 exe 无法覆盖，所以先下到旁边的临时目录，退出后再由 PowerShell 整目录换名。
// 设置和下载记录在 Electron userData（Windows 上通常是 %APPDATA%\M3U8-Downloader），不在安装目录里。

const LATEST_RELEASE_URL = 'https://api.github.com/repos/nnn5130/M3U8-Downloader/releases/latest';
const DOWNLOAD_PREFIX = '/nnn5130/M3U8-Downloader/releases/download/';
const PRODUCT_EXE = 'M3U8-Downloader.exe';
const SIDE_SUFFIXES = ['.__old', '.__new', '.__extract', '.__broken', '.__download.zip', '.__apply.ps1'];
const REDIRECT_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
]);

const ROLLBACK_FAILED_MESSAGE = '升级失败：替换安装目录时中断。如果程序没有了，请把旁边的 .__old 文件夹改回原来的名字。';

const FAILURE_MESSAGES = {
  download: '升级失败：升级包下载失败。当前安装未改动。',
  corrupt: '升级失败：升级包已损坏或不是有效的压缩包。当前安装未改动。',
  'no-exe': '升级失败：升级包里没有 ' + PRODUCT_EXE + '。当前安装未改动。',
  replace: '升级失败：无法替换安装目录。当前安装未改动。',
  unsafe: '升级失败：用户数据目录在安装目录里面，已取消升级。当前安装未改动。',
  helper: '升级失败：无法在退出后完成替换。当前安装未改动。'
};

function updatePrompt(version) {
  return '检测到新版本(' + version + ')，是否现在升级？将下载并替换当前安装目录中的程序文件，设置和下载记录会保留。应用会退出并自动重新打开。';
}

function failureMessage(reason) {
  return FAILURE_MESSAGES[reason] || FAILURE_MESSAGES.replace;
}

function canReplaceInstall(env) {
  if (!env || env.platform !== 'win32' || !env.packaged) return false;
  return /\.exe$/i.test(path.basename(String(env.execPath || '')));
}

function normalizeVersion(tag) {
  const match = /^v?(\d+(?:\.\d+){1,3})$/i.exec(String(tag || '').trim());
  return match ? match[1] : null;
}

function expectedZipName(version) {
  return 'M3U8-Downloader-win_x64-' + version + '.zip';
}

function isOfficialDownloadUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.hostname.toLowerCase() !== 'github.com') return false;
  return url.pathname.startsWith(DOWNLOAD_PREFIX) && url.pathname.length > DOWNLOAD_PREFIX.length;
}

function assertOfficialRedirect(value) {
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw Object.assign(new Error('refusing update redirect'), { code: 'DOWNLOAD' });
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw Object.assign(new Error('refusing update redirect'), { code: 'DOWNLOAD' });
  }
  const host = url.hostname.toLowerCase();
  if (host === 'github.com') {
    if (!url.pathname.startsWith('/nnn5130/M3U8-Downloader/')) {
      throw Object.assign(new Error('refusing update redirect'), { code: 'DOWNLOAD' });
    }
    return;
  }
  if (!REDIRECT_HOSTS.has(host)) {
    throw Object.assign(new Error('refusing update redirect'), { code: 'DOWNLOAD' });
  }
}

function isSameOrInside(parent, child) {
  const base = path.resolve(parent);
  const target = path.resolve(child);
  if (base === target) return true;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return target.startsWith(prefix);
}

function sidePaths(installDir) {
  const install = path.resolve(installDir);
  return {
    installDir: install,
    stagingDir: install + '.__new',
    backupDir: install + '.__old',
    extractDir: install + '.__extract',
    brokenDir: install + '.__broken'
  };
}

function assessInstallSafety(installDir, userDataDir) {
  const install = path.resolve(String(installDir || ''));
  if (!install || path.dirname(install) === install) return { ok: false, reason: 'root' };
  if (SIDE_SUFFIXES.some(suffix => install.endsWith(suffix))) return { ok: false, reason: 'reserved' };
  if (!userDataDir) return { ok: false, reason: 'unsafe' };
  const data = path.resolve(userDataDir);
  const paths = sidePaths(install);
  const zones = [install, paths.stagingDir, paths.backupDir, paths.extractDir, paths.brokenDir];
  for (let i = 0; i < zones.length; i++) {
    if (isSameOrInside(zones[i], data) || isSameOrInside(data, zones[i])) {
      return { ok: false, reason: 'unsafe' };
    }
  }
  return { ok: true, installDir: install, userDataDir: data };
}

function safeExeName(name) {
  const text = String(name || '');
  if (!text || text !== path.basename(text) || text === '.' || text === '..' || !/\.exe$/i.test(text)) {
    throw Object.assign(new Error('bad exe name'), { code: 'UNSAFE' });
  }
  return text;
}

function safeRemove(fsLike, target) {
  if (!target) return;
  const resolved = path.resolve(target);
  if (!SIDE_SUFFIXES.some(suffix => resolved.endsWith(suffix))) {
    throw Object.assign(new Error('refusing to remove ' + resolved), { code: 'UNSAFE' });
  }
  const io = fsLike || fs;
  if (!io.existsSync(resolved)) return;
  const stat = io.statSync(resolved);
  if (stat.isDirectory()) io.rmSync(resolved, { recursive: true, force: true });
  else io.unlinkSync(resolved);
}

function hasExe(fsLike, dir, exeName) {
  try {
    const target = path.join(dir, exeName);
    if (!fsLike.existsSync(target)) return false;
    return Boolean(fsLike.statSync(target).isFile());
  } catch (error) {
    return false;
  }
}

function recoverInstallDir(options) {
  const fsLike = options.fs || fs;
  const exeName = safeExeName(options.exeName || PRODUCT_EXE);
  const safety = assessInstallSafety(options.installDir, options.userDataDir);
  if (!safety.ok) return { action: 'unsafe' };
  const paths = sidePaths(safety.installDir);
  const installOk = hasExe(fsLike, paths.installDir, exeName);
  const backupOk = hasExe(fsLike, paths.backupDir, exeName);
  const stagingOk = hasExe(fsLike, paths.stagingDir, exeName);

  // 上次替换中断时，旧版本整目录还在 .__old。安装目录里没有 exe 才把它搬回来。
  if (!installOk && backupOk) {
    if (fsLike.existsSync(paths.installDir)) {
      safeRemove(fsLike, paths.brokenDir);
      fsLike.renameSync(paths.installDir, paths.brokenDir);
    }
    fsLike.renameSync(paths.backupDir, paths.installDir);
    if (hasExe(fsLike, paths.installDir, exeName)) safeRemove(fsLike, paths.brokenDir);
    return { action: 'restored' };
  }

  if (!fsLike.existsSync(paths.installDir) && !backupOk && stagingOk) {
    fsLike.renameSync(paths.stagingDir, paths.installDir);
    return { action: 'adopted-staging' };
  }

  if (installOk) {
    safeRemove(fsLike, paths.backupDir);
    safeRemove(fsLike, paths.stagingDir);
    safeRemove(fsLike, paths.extractDir);
    safeRemove(fsLike, paths.brokenDir);
    return { action: 'cleaned' };
  }
  return { action: 'none' };
}

function restoreBackup(fsLike, paths, exeName) {
  if (fsLike.existsSync(paths.installDir) && !hasExe(fsLike, paths.installDir, exeName)) {
    safeRemove(fsLike, paths.brokenDir);
    fsLike.renameSync(paths.installDir, paths.brokenDir);
    safeRemove(fsLike, paths.brokenDir);
  }
  if (!fsLike.existsSync(paths.installDir) && fsLike.existsSync(paths.backupDir)) {
    fsLike.renameSync(paths.backupDir, paths.installDir);
  }
  if (!hasExe(fsLike, paths.installDir, exeName)) {
    throw Object.assign(new Error('restore failed'), { code: 'REPLACE', rollbackFailed: true });
  }
}

function replaceInstallTree(options) {
  const fsLike = options.fs || fs;
  const exeName = safeExeName(options.exeName || PRODUCT_EXE);
  const safety = assessInstallSafety(options.installDir, options.userDataDir);
  if (!safety.ok) throw Object.assign(new Error('unsafe install'), { code: 'UNSAFE' });
  const paths = sidePaths(safety.installDir);
  if (!hasExe(fsLike, paths.stagingDir, exeName)) {
    throw Object.assign(new Error('staged update has no executable'), { code: 'NO_EXE' });
  }
  if (!hasExe(fsLike, paths.installDir, exeName)) {
    throw Object.assign(new Error('install has no executable'), { code: 'REPLACE' });
  }
  if (fsLike.existsSync(paths.backupDir)) safeRemove(fsLike, paths.backupDir);

  let movedAside = false;
  try {
    fsLike.renameSync(paths.installDir, paths.backupDir);
    movedAside = true;
    fsLike.renameSync(paths.stagingDir, paths.installDir);
    if (!hasExe(fsLike, paths.installDir, exeName)) {
      throw Object.assign(new Error('exe missing after swap'), { code: 'REPLACE' });
    }
  } catch (error) {
    if (movedAside) {
      try {
        restoreBackup(fsLike, paths, exeName);
      } catch (rollbackError) {
        error.rollbackFailed = true;
      }
    }
    if (!error.code) error.code = 'REPLACE';
    throw error;
  }
  try {
    safeRemove(fsLike, paths.backupDir);
  } catch (error) {
    // 新目录已经就位。残留的 .__old 留给下次启动清理。
  }
  return { action: 'applied' };
}

function parseLatestRelease(body) {
  let text = body;
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (!text || text[0] !== '{') return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.draft || data.prerelease) return null;
  if (typeof data.tag_name !== 'string') return null;
  const version = normalizeVersion(data.tag_name);
  if (!version) return null;
  return {
    version: version,
    tagName: data.tag_name,
    assets: Array.isArray(data.assets) ? data.assets : []
  };
}

function selectWindowsZipAsset(release, allowUrl) {
  if (!release || !release.version) return null;
  const allow = typeof allowUrl === 'function' ? allowUrl : isOfficialDownloadUrl;
  const name = expectedZipName(release.version);
  const assets = release.assets || [];
  let found = null;
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    if (!asset || asset.name !== name || typeof asset.browser_download_url !== 'string') continue;
    found = asset;
    break;
  }
  if (!found || !allow(found.browser_download_url)) return null;
  const size = Number(found.size);
  return {
    name: name,
    version: release.version,
    url: found.browser_download_url,
    size: Number.isFinite(size) && size > 0 ? size : 0
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function corrupt(message) {
  return Object.assign(new Error(message || 'invalid zip'), { code: 'CORRUPT' });
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (i < 0 || buf.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  throw corrupt('missing end of central directory');
}

function listEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw corrupt('too small');
  const eocd = findEocd(buf);
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) throw corrupt('multi-disk zip');
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw corrupt('zip64 is not supported');
  if (cdOffset + cdSize > buf.length) throw corrupt('central directory out of range');
  const entries = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (entries.length < entryCount) {
    if (cursor + 46 > cdEnd) throw corrupt('truncated central directory');
    if (buf.readUInt32LE(cursor) !== 0x02014b50) throw corrupt('bad central directory');
    const madeBy = buf.readUInt16LE(cursor + 4) >>> 8;
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    if (localOffset === 0xffffffff || compressedSize === 0xffffffff) throw corrupt('zip64 is not supported');
    if (cursor + 46 + nameLen + extraLen + commentLen > cdEnd) throw corrupt('central name out of range');
    const name = buf.slice(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    entries.push({
      madeBy: madeBy,
      flags: flags,
      method: method,
      crc: crc,
      compressedSize: compressedSize,
      uncompressedSize: uncompressedSize,
      localOffset: localOffset,
      externalAttr: externalAttr,
      name: name
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function normalizeEntryName(name) {
  const text = String(name || '').replace(/\\/g, '/');
  if (!text || text.startsWith('/') || /^[a-zA-Z]:/.test(text)) throw corrupt('unsafe entry path');
  const parts = text.split('/');
  if (parts.some(part => part === '..' || part === '.')) throw corrupt('unsafe entry path');
  if (parts.slice(0, -1).some(part => part === '')) throw corrupt('unsafe entry path');
  return text;
}

function safeZipPath(root, name) {
  const cleaned = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!cleaned) return path.resolve(root);
  const dest = path.resolve(root, ...cleaned.split('/'));
  if (!isSameOrInside(root, dest)) throw corrupt('unsafe entry path');
  return dest;
}

function isUnixSymlink(entry) {
  if (entry.madeBy !== 3) return false;
  const mode = (entry.externalAttr >>> 16) & 0xffff;
  return (mode & 0o170000) === 0o120000;
}

function isDirectoryEntry(entry) {
  if (String(entry.name || '').replace(/\\/g, '/').endsWith('/')) return true;
  if (entry.madeBy === 3) {
    const mode = (entry.externalAttr >>> 16) & 0xffff;
    if ((mode & 0o170000) === 0o040000) return true;
  }
  return false;
}

function entryBytes(buf, entry) {
  const local = entry.localOffset;
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw corrupt('bad local header');
  const nameLen = buf.readUInt16LE(local + 26);
  const extraLen = buf.readUInt16LE(local + 28);
  const dataStart = local + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) throw corrupt('compressed data out of range');
  return buf.slice(dataStart, dataEnd);
}

function extractZip(buf, destDir, fsLike) {
  const io = fsLike || fs;
  const entries = listEntries(buf);
  io.mkdirSync(destDir, { recursive: true });
  entries.forEach(entry => {
    if (entry.flags & 0x1) throw corrupt('encrypted zip');
    if (isUnixSymlink(entry)) throw corrupt('symlink entry');
    const name = normalizeEntryName(entry.name);
    if (isDirectoryEntry(entry)) {
      io.mkdirSync(safeZipPath(destDir, name), { recursive: true });
      return;
    }
    if (entry.method !== 0 && entry.method !== 8) throw corrupt('unsupported compression');
    const compressed = entryBytes(buf, entry);
    let output;
    try {
      output = entry.method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed);
    } catch (error) {
      throw corrupt('inflate failed');
    }
    if (output.length !== entry.uncompressedSize || crc32(output) !== entry.crc) throw corrupt('crc mismatch');
    const dest = safeZipPath(destDir, name);
    io.mkdirSync(path.dirname(dest), { recursive: true });
    io.writeFileSync(dest, output);
  });
}

function findPayloadRoot(dir, exeName, fsLike) {
  if (hasExe(fsLike, dir, exeName)) return dir;
  let names = [];
  try {
    names = fsLike.readdirSync(dir);
  } catch (error) {
    throw corrupt('unreadable archive');
  }
  const useful = names.filter(name => name !== '__MACOSX' && name !== '.DS_Store');
  if (useful.length === 1) {
    const only = path.join(dir, useful[0]);
    try {
      if (fsLike.statSync(only).isDirectory() && hasExe(fsLike, only, exeName)) return only;
    } catch (error) {
      // 落到下面的统一错误
    }
  }
  throw Object.assign(new Error('no executable in archive'), { code: 'NO_EXE' });
}

function stagePayload(zipBuffer, installDir, exeName, fsLike) {
  const paths = sidePaths(installDir);
  safeRemove(fsLike, paths.extractDir);
  safeRemove(fsLike, paths.stagingDir);
  fsLike.mkdirSync(paths.extractDir, { recursive: true });
  try {
    extractZip(zipBuffer, paths.extractDir, fsLike);
    const root = findPayloadRoot(paths.extractDir, exeName, fsLike);
    fsLike.renameSync(root, paths.stagingDir);
  } catch (error) {
    safeRemove(fsLike, paths.extractDir);
    safeRemove(fsLike, paths.stagingDir);
    if (error && typeof error === 'object' && error.code !== 'NO_EXE' && error.code !== 'UNSAFE') {
      error.code = 'CORRUPT';
    }
    throw error;
  }
  safeRemove(fsLike, paths.extractDir);
  if (!hasExe(fsLike, paths.stagingDir, exeName)) {
    safeRemove(fsLike, paths.stagingDir);
    throw Object.assign(new Error('no executable in archive'), { code: 'NO_EXE' });
  }
  return paths.stagingDir;
}

function cleanupAfterFailure(fsLike, installDir, exeName) {
  const paths = sidePaths(installDir);
  safeRemove(fsLike, paths.extractDir);
  safeRemove(fsLike, paths.stagingDir);
  if (hasExe(fsLike, paths.installDir, exeName)) {
    safeRemove(fsLike, paths.backupDir);
    safeRemove(fsLike, paths.brokenDir);
  }
}

function isProtectedPath(installDir, userDataDir, target) {
  const resolved = path.resolve(target);
  if (path.resolve(installDir) === resolved || isSameOrInside(installDir, resolved)) return true;
  if (userDataDir && (path.resolve(userDataDir) === resolved || isSameOrInside(userDataDir, resolved))) return true;
  return false;
}

function chooseOutsideFile(installDir, userDataDir, fileName, siblingSuffix) {
  const tmp = path.join(os.tmpdir(), fileName);
  if (!isProtectedPath(installDir, userDataDir, tmp)) return tmp;
  return path.resolve(installDir) + siblingSuffix;
}

function unlinkExact(fsLike, target, installDir, userDataDir) {
  if (!target) return;
  if (isProtectedPath(installDir, userDataDir, target)) {
    throw Object.assign(new Error('refusing to delete protected path'), { code: 'UNSAFE' });
  }
  try {
    fsLike.unlinkSync(target);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function downloadToFile(transport, url, dest, options, fsLike, onProgress, total) {
  if (typeof transport.stream !== 'function') {
    return Promise.resolve(transport(url, Object.assign({}, options, { responseType: 'buffer', encoding: null }))).then(response => {
      const body = response && response.body;
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
      if (total > 0 && buf.length !== total) {
        throw Object.assign(new Error('downloaded size mismatch'), { code: 'DOWNLOAD' });
      }
      fsLike.mkdirSync(path.dirname(dest), { recursive: true });
      fsLike.writeFileSync(dest, buf);
      if (onProgress) onProgress(1);
      return buf.length;
    }).catch(error => {
      if (error && typeof error === 'object') error.code = 'DOWNLOAD';
      throw error;
    });
  }
  return new Promise((resolve, reject) => {
    const partial = dest + '.partial';
    let stream;
    try {
      stream = transport.stream(url, options);
    } catch (error) {
      if (error && typeof error === 'object' && !error.code) error.code = 'DOWNLOAD';
      reject(error);
      return;
    }
    fsLike.mkdirSync(path.dirname(dest), { recursive: true });
    const out = fsLike.createWriteStream(partial);
    let settled = false;
    let received = 0;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      const wrapped = error || new Error('download failed');
      wrapped.code = 'DOWNLOAD';
      try { stream.destroy(); } catch (ignore) {}
      try { out.destroy(); } catch (ignore) {}
      try { fsLike.unlinkSync(partial); } catch (ignore) {}
      reject(wrapped);
    };
    const counter = new Transform({
      transform(chunk, enc, cb) {
        received += chunk.length;
        if (onProgress && total > 0) onProgress(Math.min(0.99, received / total));
        cb(null, chunk);
      }
    });
    counter.on('error', fail);
    stream.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      if (total > 0 && received !== total) {
        fail(Object.assign(new Error('downloaded size mismatch'), { code: 'DOWNLOAD' }));
        return;
      }
      try {
        fsLike.renameSync(partial, dest);
      } catch (error) {
        fail(error);
        return;
      }
      settled = true;
      if (onProgress) onProgress(1);
      resolve(received);
    });
    stream.pipe(counter).pipe(out);
  });
}

function withRedirectGuard(options) {
  const next = Object.assign({}, options || {});
  const hooks = Object.assign({}, next.hooks);
  const previous = hooks.beforeRedirect ? [].concat(hooks.beforeRedirect) : [];
  previous.push((redirectOptions) => {
    const raw = redirectOptions && redirectOptions.url;
    const value = typeof raw === 'string' ? raw : (raw && (raw.href || String(raw))) || '';
    assertOfficialRedirect(value);
  });
  hooks.beforeRedirect = previous;
  next.hooks = hooks;
  return next;
}

function psQuote(value) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) throw Object.assign(new Error('unsafe path'), { code: 'UNSAFE' });
  return "'" + text.replace(/'/g, "''") + "'";
}

function renderApplyScript(options) {
  const exeName = safeExeName(options.exeName || PRODUCT_EXE);
  const pid = Number(options.pid);
  if (!Number.isInteger(pid) || pid <= 0) throw Object.assign(new Error('bad pid'), { code: 'UNSAFE' });
  const install = psQuote(path.resolve(options.installDir));
  const staging = psQuote(path.resolve(options.installDir) + '.__new');
  const backup = psQuote(path.resolve(options.installDir) + '.__old');
  const exe = psQuote(exeName);
  // 路径只用单引号字面量。脚本里不出现 userData，避免误删设置。
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '$pidToWait = ' + pid,
    '$install = ' + install,
    '$staging = ' + staging,
    '$backup = ' + backup,
    '$exeName = ' + exe,
    "$log = Join-Path $env:TEMP 'm3u8-downloader-update.log'",
    'function Write-Log([string]$message) {',
    "  Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' ' + $message) -ErrorAction SilentlyContinue",
    '}',
    'function Test-Exe([string]$dir) {',
    '  return Test-Path -LiteralPath (Join-Path $dir $exeName)',
    '}',
    'function Move-Tree([string]$from, [string]$to) {',
    '  for ($i = 0; $i -lt 30; $i++) {',
    '    try {',
    '      Move-Item -LiteralPath $from -Destination $to -ErrorAction Stop',
    '      return $true',
    '    } catch {',
    '      Start-Sleep -Seconds 1',
    '    }',
    '  }',
    '  return $false',
    '}',
    'function Restore-Backup {',
    '  if ((Test-Path -LiteralPath $install) -and -not (Test-Exe $install)) {',
    '    Remove-Item -LiteralPath $install -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '  if (-not (Test-Path -LiteralPath $install) -and (Test-Path -LiteralPath $backup)) {',
    '    Move-Item -LiteralPath $backup -Destination $install -ErrorAction Stop',
    '  }',
    '}',
    'function Start-App([string]$dir) {',
    '  if (-not (Test-Exe $dir)) { return }',
    '  Start-Process -FilePath (Join-Path $dir $exeName) -WorkingDirectory $dir | Out-Null',
    '}',
    'Set-Location -LiteralPath $env:TEMP',
    "$ready = Join-Path $env:TEMP ('m3u8-update-ready-' + $pidToWait)",
    "$cancel = Join-Path $env:TEMP ('m3u8-update-cancel-' + $pidToWait)",
    "Set-Content -LiteralPath $ready -Value '1'",
    'if (Test-Path -LiteralPath $cancel) { exit 1 }',
    '# step-wait',
    '$waited = 0',
    'while ($waited -lt 120) {',
    '  if (Test-Path -LiteralPath $cancel) { exit 1 }',
    '  $alive = $false',
    '  try {',
    '    $proc = Get-Process -Id $pidToWait -ErrorAction SilentlyContinue',
    "    if ($null -ne $proc) { $alive = $true }",
    '  } catch {',
    '    $alive = $false',
    '  }',
    '  if (-not $alive) { break }',
    '  Start-Sleep -Seconds 1',
    '  $waited++',
    '}',
    'if ($waited -ge 120) {',
    "  Write-Log 'process still running'",
    '  exit 1',
    '}',
    'if (Test-Path -LiteralPath $cancel) { exit 1 }',
    'Remove-Item -LiteralPath $ready -Force -ErrorAction SilentlyContinue',
    'if ((Test-Exe $install) -and (Test-Path -LiteralPath $backup)) {',
    '  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue',
    '}',
    '# step-move-install',
    'if (-not (Move-Tree $install $backup)) {',
    "  Write-Log 'could not move install aside'",
    '  try { Start-App $install } catch { Write-Log $_.Exception.Message }',
    '  exit 1',
    '}',
    '# step-move-staging',
    'if (-not (Move-Tree $staging $install)) {',
    "  Write-Log 'could not move staging into place'",
    '  # step-rollback',
    '  try { Restore-Backup } catch { Write-Log $_.Exception.Message }',
    '  try { Start-App $install } catch { Write-Log $_.Exception.Message }',
    '  exit 1',
    '}',
    'if (-not (Test-Exe $install)) {',
    "  Write-Log 'exe missing after swap'",
    '  try {',
    '    if (Test-Path -LiteralPath $install) { Remove-Item -LiteralPath $install -Recurse -Force }',
    '    Restore-Backup',
    '  } catch { Write-Log $_.Exception.Message }',
    '  try { Start-App $install } catch { Write-Log $_.Exception.Message }',
    '  exit 1',
    '}',
    '# step-start',
    'try { Start-App $install } catch { Write-Log $_.Exception.Message }',
    'Start-Sleep -Seconds 2',
    '# step-remove-backup',
    'if (Test-Path -LiteralPath $backup) {',
    '  try { Remove-Item -LiteralPath $backup -Recurse -Force } catch { Write-Log $_.Exception.Message }',
    '}',
    'exit 0',
    ''
  ].join('\r\n');
}

function launchWindowsHelper(spawn, scriptPath) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const bundled = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const program = process.platform === 'win32' ? bundled : 'powershell.exe';
  const child = spawn(program, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: os.tmpdir()
  });
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

function reasonCode(error) {
  const code = error && error.code;
  if (code === 'NO_EXE') return 'no-exe';
  if (code === 'CORRUPT') return 'corrupt';
  if (code === 'DOWNLOAD') return 'download';
  if (code === 'UNSAFE') return 'unsafe';
  if (code === 'REPLACE') return 'replace';
  return '';
}

async function fetchReleaseText(transport, url, options) {
  const response = await transport(url, options);
  const body = response && response.body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  return typeof body === 'string' ? body : '';
}

async function offerWindowsZipUpdate(options) {
  const state = options.state || { declinedVersion: null, busy: false };
  if (state.busy) return { action: 'busy' };
  state.busy = true;
  try {
    return await offerBody(options, state);
  } finally {
    state.busy = false;
  }
}

async function offerBody(options, state) {
  const fsLike = options.fs || fs;
  const exeName = safeExeName(options.exeName || PRODUCT_EXE);
  const safety = assessInstallSafety(options.installDir, options.userDataDir);
  if (!safety.ok) return { action: 'none', reason: safety.reason || 'unsafe' };
  if (!hasExe(fsLike, safety.installDir, exeName)) return { action: 'none', reason: 'not-installed' };

  try {
    recoverInstallDir({
      installDir: safety.installDir,
      userDataDir: safety.userDataDir,
      exeName: exeName,
      fs: fsLike
    });
  } catch (error) {
    return { action: 'none', reason: 'recover' };
  }

  const transport = options.got;
  const releaseUrl = options.releaseUrl || LATEST_RELEASE_URL;
  let release = null;
  try {
    const text = await fetchReleaseText(transport, releaseUrl, options.apiOptions || {});
    release = parseLatestRelease(text);
  } catch (error) {
    return { action: 'none', reason: 'unavailable' };
  }
  if (!release || !isNewerVersion(release.version, options.localVersion)) {
    return { action: 'none', reason: release ? 'current' : 'unavailable' };
  }
  const asset = selectWindowsZipAsset(release, options.allowDownloadUrl);
  if (!asset) return { action: 'none', reason: 'no-asset' };
  if (state.declinedVersion === release.version) return { action: 'none', reason: 'declined' };
  if (typeof options.ask !== 'function') return { action: 'none', reason: 'no-window' };

  const answer = await options.ask(updatePrompt(release.version));
  if (answer == null) return { action: 'none', reason: 'no-window' };
  if (answer !== true) {
    state.declinedVersion = release.version;
    return { action: 'declined', version: release.version };
  }

  const notify = typeof options.notify === 'function' ? options.notify : function () {};
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const stamp = crypto.createHash('sha1').update(safety.installDir).digest('hex').slice(0, 10);
  const zipPath = chooseOutsideFile(safety.installDir, safety.userDataDir, 'm3u8-' + stamp + '.zip', '.__download.zip');
  const applyMode = options.applyMode === 'now' ? 'now' : 'helper';
  try {
    await downloadToFile(
      transport,
      asset.url,
      zipPath,
      withRedirectGuard(options.downloadOptions || options.apiOptions || {}),
      fsLike,
      onProgress,
      asset.size
    );
    const zipBuffer = fsLike.readFileSync(zipPath);
    unlinkExact(fsLike, zipPath, safety.installDir, safety.userDataDir);
    try { fsLike.unlinkSync(zipPath + '.partial'); } catch (error) {}
    stagePayload(zipBuffer, safety.installDir, exeName, fsLike);
    if (applyMode === 'now') {
      replaceInstallTree({
        installDir: safety.installDir,
        userDataDir: safety.userDataDir,
        exeName: exeName,
        fs: fsLike
      });
      if (onProgress) onProgress(-1);
      return { action: 'applied', version: release.version };
    }
    const scriptPath = chooseOutsideFile(safety.installDir, safety.userDataDir, 'm3u8-' + stamp + '.ps1', '.__apply.ps1');
    const script = renderApplyScript({
      installDir: safety.installDir,
      exeName: exeName,
      pid: options.pid || process.pid
    });
    fsLike.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fsLike.writeFileSync(scriptPath, script);
    if (typeof options.spawnHelper !== 'function') {
      throw Object.assign(new Error('missing helper launcher'), { code: 'REPLACE' });
    }
    options.spawnHelper(scriptPath);
    if (onProgress) onProgress(-1);
    return { action: 'exit', version: release.version, scriptPath: scriptPath };
  } catch (error) {
    try { unlinkExact(fsLike, zipPath, safety.installDir, safety.userDataDir); } catch (ignore) {}
    try { fsLike.unlinkSync(zipPath + '.partial'); } catch (ignore) {}
    try { cleanupAfterFailure(fsLike, safety.installDir, exeName); } catch (ignore) {}
    if (onProgress) onProgress(-1);
    if (error && error.rollbackFailed) {
      notify(ROLLBACK_FAILED_MESSAGE);
      return { action: 'failed', version: release.version, reason: 'rollback', rollbackFailed: true };
    }
    const reason = reasonCode(error) || (applyMode === 'now' ? 'replace' : 'helper');
    notify(failureMessage(reason));
    return { action: 'failed', version: release.version, reason: reason, rollbackFailed: false };
  }
}

module.exports = {
  LATEST_RELEASE_URL,
  DOWNLOAD_PREFIX,
  PRODUCT_EXE,
  ROLLBACK_FAILED_MESSAGE,
  updatePrompt,
  failureMessage,
  canReplaceInstall,
  normalizeVersion,
  expectedZipName,
  isOfficialDownloadUrl,
  assertOfficialRedirect,
  assessInstallSafety,
  safeRemove,
  recoverInstallDir,
  replaceInstallTree,
  parseLatestRelease,
  selectWindowsZipAsset,
  crc32,
  extractZip,
  stagePayload,
  renderApplyScript,
  launchWindowsHelper,
  offerWindowsZipUpdate
};
