const fs = require('fs');
const path = require('path');
const taskState = require('./task-state');

// 初始化片段只在缺失时下载。已有文件直接复用，避免续传时改写媒体分片。
async function ensureInitializationSegments(options) {
  const settings = options || {};
  const fsLike = settings.fs || fs;
  const segments = Array.isArray(settings.segments) ? settings.segments : [];
  const groups = taskState.initGroups(segments);
  const files = [];
  let downloaded = 0;
  for (let i = 0; i < groups.length; i++) {
    if (typeof settings.isActive === 'function' && !settings.isActive()) {
      const stopped = new Error('stopped');
      stopped.code = 'ESTOP';
      throw stopped;
    }
    const group = groups[i];
    const dest = path.join(settings.dir, taskState.initFileName(group.start));
    taskState.discardEmptyFile(dest, fsLike);
    if (taskState.fileSize(dest, fsLike) > 0) {
      files.push(dest);
      continue;
    }
    if (typeof settings.fetchBytes !== 'function') {
      throw new Error('initialization segment is unavailable');
    }
    const uri = taskState.resolveMediaUri(settings.playlistUrl, group.map.uri, settings.urlPrefix);
    let bytes = await settings.fetchBytes(uri, group.map && group.map.byterange);
    if (typeof settings.decrypt === 'function') {
      bytes = await settings.decrypt(bytes, group);
    }
    if (taskState.writeBytesIfAbsent(dest, bytes, fsLike)) downloaded += 1;
    files.push(dest);
  }
  return { files: files, downloaded: downloaded };
}

async function fetchResourceBytes(uri, options) {
  const settings = options || {};
  const fsLike = settings.fs || fs;
  const byterange = settings.byterange;
  if (/^file:\/\//i.test(String(uri || ''))) {
    let filePath = String(uri).replace(/^file:\/\/\//i, '');
    try {
      filePath = decodeURIComponent(filePath);
    } catch (error) {}
    const query = filePath.indexOf('?');
    if (query >= 0) filePath = filePath.slice(0, query);
    if (!fsLike.existsSync(filePath)) {
      const missing = new Error('initialization segment not found');
      missing.code = 'ENOENT';
      throw missing;
    }
    return taskState.sliceByteRange(fsLike.readFileSync(filePath), byterange);
  }
  const headers = Object.assign({}, settings.headers || {});
  if (byterange && Number.isFinite(Number(byterange.length))) {
    const offset = Number.isFinite(Number(byterange.offset)) ? Number(byterange.offset) : 0;
    const length = Number(byterange.length);
    headers.Range = 'bytes=' + offset + '-' + (offset + length - 1);
  }
  if (typeof settings.got !== 'function') {
    throw new Error('HTTP client is unavailable');
  }
  const response = await settings.got(uri, {
    headers: headers,
    timeout: settings.timeout,
    retry: 0,
    agent: settings.agent,
    responseType: 'buffer',
    https: { rejectUnauthorized: false }
  });
  let body = response && response.body != null ? response.body : Buffer.alloc(0);
  if (!Buffer.isBuffer(body)) body = Buffer.from(body);
  const status = response && response.statusCode;
  if (byterange && status !== 206) body = taskState.sliceByteRange(body, byterange);
  return body;
}

module.exports = {
  ensureInitializationSegments,
  fetchResourceBytes
};
