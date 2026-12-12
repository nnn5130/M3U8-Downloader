const path = require('path');

function isCompletedStatus(status) {
  if (!status || typeof status !== 'string') return false;
  if (status.indexOf('失败') >= 0) return false;
  if (status.indexOf('合并中') >= 0) return false;
  return status === '已完成' || status.indexOf('已完成') === 0;
}

function isFailedStatus(status) {
  if (!status || typeof status !== 'string') return false;
  return status.indexOf('失败') >= 0 || status.indexOf('合并出错') >= 0 || status.indexOf('请检查链接') >= 0;
}

function isInProgressStatus(status) {
  if (!status || typeof status !== 'string') return true;
  if (status.indexOf('已停止') === 0) return false;
  if (isCompletedStatus(status) || isFailedStatus(status)) return false;
  return true;
}

function videoRank(video) {
  const status = video && video.status;
  let rank = Number(video && video.segment_downloaded) || 0;
  if (video && video.videopath) rank += 1000000;
  if ((video && video.state === 'completed') || isCompletedStatus(status)) rank += 100000000;
  else if ((video && video.state === 'failed') || isFailedStatus(status)) rank += 10000;
  return rank;
}

function stoppedStatus(video) {
  const downloaded = Number(video && video.segment_downloaded) || 0;
  const total = Number(video && video.segment_total) || 0;
  if (total > 0) return `已停止 ${downloaded}/${total}`;
  return '已停止';
}

function normalizeVideo(video) {
  const source = video || {};
  const status = source.status || '';
  if (source.state === 'completed' || isCompletedStatus(status)) {
    return {
      video: Object.assign({}, source, { state: 'completed' }),
      changed: source.state !== 'completed'
    };
  }
  if (source.state === 'failed' || isFailedStatus(status)) {
    return {
      video: Object.assign({}, source, { state: 'failed' }),
      changed: source.state !== 'failed'
    };
  }
  const inProgress = source.state === 'downloading' || source.state === 'merging' || isInProgressStatus(status);
  const nextStatus = inProgress ? stoppedStatus(source) : (status || '已停止');
  return {
    video: Object.assign({}, source, { state: 'stopped', status: nextStatus }),
    changed: source.state !== 'stopped' || source.status !== nextStatus
  };
}

function dedupeVideos(videos) {
  const order = [];
  const best = new Map();
  videos.forEach(video => {
    const key = String(video.id);
    if (!best.has(key)) {
      order.push(key);
      best.set(key, video);
      return;
    }
    if (videoRank(video) > videoRank(best.get(key))) best.set(key, video);
  });
  return order.map(key => best.get(key));
}

function normalizeVideoList(videos) {
  const list = Array.isArray(videos) ? videos : [];
  let changed = false;
  const normalized = list.map(video => {
    const result = normalizeVideo(video);
    if (result.changed) changed = true;
    return result.video;
  });
  const deduped = dedupeVideos(normalized);
  if (deduped.length !== normalized.length) changed = true;
  return { videos: deduped, changed };
}

function startStopLabel(video) {
  if (!video) return '重新开始';
  if (video.state === 'completed') return '已完成';
  if (video.state === 'merging') return '合并中';
  if (video.state === 'downloading') return '停止';
  return '重新开始';
}

function isStartStopDisabled(video) {
  return !video || video.state === 'completed' || video.state === 'merging';
}

function segmentFileName(index) {
  return `${String(index + 1).padStart(6, '0')}.ts`;
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH',
  'EPIPE', 'EPROTO', 'EAI_FAIL', 'EHOSTDOWN', 'ENETRESET', 'EADDRNOTAVAIL',
  'ERR_SOCKET_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'EAI_NODATA'
]);

function httpStatusCode(error) {
  if (!error || typeof error !== 'object') return 0;
  if (typeof error.statusCode === 'number') return error.statusCode;
  if (error.response && typeof error.response.statusCode === 'number') return error.response.statusCode;
  const match = String(error.message || '').match(/Response code (\d{3})/);
  return match ? Number(match[1]) : 0;
}

// 连接被重置、超时、DNS 失败、以及 408/429/5xx 视为可恢复。404 这类明确的 HTTP 拒绝仍按失败处理。
function isTransientNetworkError(error) {
  if (!error || typeof error !== 'object') return false;
  const statusCode = httpStatusCode(error);
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) return true;
  if (statusCode >= 400 && statusCode < 500) return false;
  if (error.name === 'HTTPError') return false;
  if (error.name === 'TimeoutError') return true;
  const code = error.code ? String(error.code) : '';
  if (TRANSIENT_NETWORK_CODES.has(code)) return true;
  const message = String(error.message || '').toLowerCase();
  if (/timeout|timed out|socket hang up|econnreset|econnrefused|enotfound|eai_again|getaddrinfo|enetunreach|enetdown|ehostunreach/.test(message)) {
    return true;
  }
  if (error.cause && error.cause !== error && isTransientNetworkError(error.cause)) return true;
  return false;
}

function reconnectStatus(video) {
  const downloaded = Number(video && video.segment_downloaded) || 0;
  const total = Number(video && video.segment_total) || 0;
  if (video && video.isLiving) {
    return downloaded > 0 ? `网络中断，等待恢复 [${downloaded}]` : '网络中断，等待恢复...';
  }
  if (total > 0) return `网络中断，等待恢复 ${downloaded}/${total}`;
  return '网络中断，等待恢复...';
}

function markReconnect(video, notify) {
  if (!video) return false;
  if (video.state === 'stopped' || video.state === 'completed' || video.state === 'failed' || video.state === 'merging') return false;
  const next = reconnectStatus(video);
  if (video.state === 'downloading' && video.status === next) return true;
  video.state = 'downloading';
  video.status = next;
  if (typeof notify === 'function') notify(video);
  return true;
}

// 断线不计入“多次尝试失败”。只有明确拒绝（如 404）才会在达到上限后失败。
function segmentFailureAction(error, permanentRetries, limit) {
  const max = Number(limit) > 0 ? Number(limit) : 10;
  const used = Number(permanentRetries) || 0;
  if (isTransientNetworkError(error)) {
    return { action: 'reconnect', permanentRetries: used };
  }
  const next = used + 1;
  if (next >= max) return { action: 'fail', permanentRetries: next };
  return { action: 'retry', permanentRetries: next };
}

// 同一任务上的失败共用一次等待。有分片成功时提前结束等待，停止后不再继续。
function createReconnectGate(options) {
  const settings = options || {};
  const sleep = typeof settings.sleep === 'function'
    ? settings.sleep
    : (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const baseDelay = Number(settings.baseDelay) > 0 ? Number(settings.baseDelay) : 2000;
  const maxDelay = Number(settings.maxDelay) > 0 ? Number(settings.maxDelay) : 15000;
  const sliceMs = Number(settings.sliceMs) > 0 ? Number(settings.sliceMs) : 200;
  let delay = baseDelay;
  let pending = null;
  let generation = 0;
  let waiting = false;

  function noteSuccess() {
    waiting = false;
    delay = baseDelay;
    generation += 1;
  }

  async function wait(isActive, onWait) {
    if (typeof isActive === 'function' && !isActive()) return false;
    if (pending) {
      await pending;
      return typeof isActive !== 'function' || isActive();
    }
    waiting = true;
    if (typeof onWait === 'function') {
      try { onWait(); } catch (error) {}
    }
    const current = delay;
    const gen = generation;
    delay = Math.min(maxDelay, delay * 2);
    let cancelled = false;
    pending = (async () => {
      let left = current;
      while (left > 0) {
        if (typeof isActive === 'function' && !isActive()) {
          cancelled = true;
          break;
        }
        if (generation !== gen) break;
        const slice = Math.min(sliceMs, left);
        await sleep(slice);
        left -= slice;
      }
    })();
    try {
      await pending;
    } finally {
      pending = null;
    }
    if (cancelled) {
      waiting = false;
      return false;
    }
    return typeof isActive !== 'function' || isActive();
  }

  return {
    noteSuccess: noteSuccess,
    wait: wait,
    isWaiting: function () { return waiting; }
  };
}

function segmentDuration(segment) {
  const value = Number(segment && segment.duration);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function rangeDuration(segments, start, end) {
  let acc = 0;
  const list = Array.isArray(segments) ? segments : [];
  const from = Math.max(0, start);
  const to = Math.min(list.length, end);
  for (let i = from; i < to; i++) acc += segmentDuration(list[i]);
  return acc;
}

// 未勾选、或数量/时长不是正数时，按不拆分处理。
function normalizeSplitRequest(split) {
  if (!split || split.enabled !== true) return null;
  if (split.mode === 'count') {
    const count = Math.floor(Number(split.count));
    if (!(count > 0)) return null;
    return { enabled: true, mode: 'count', count: count, minutes: 0 };
  }
  if (split.mode === 'duration') {
    const minutes = Number(split.minutes);
    if (!(minutes > 0) || !Number.isFinite(minutes)) return null;
    return { enabled: true, mode: 'duration', count: 0, minutes: minutes };
  }
  return null;
}

function splitRangesByCount(length, count) {
  const total = Math.max(0, Number(length) || 0);
  const size = Math.floor(Number(count));
  if (!(size > 0) || total <= 0) return [{ start: 0, end: total }];
  const parts = [];
  for (let start = 0; start < total; start += size) {
    parts.push({ start: start, end: Math.min(total, start + size) });
  }
  return parts;
}

// 累计时长达到目标就结束当前段，跨过目标的那个分片仍归当前段。
// 单个分片长于目标时单独成段。最后一段不足一个周期也保留。
function splitRangesByDuration(segments, targetSeconds) {
  const list = Array.isArray(segments) ? segments : [];
  const target = Number(targetSeconds);
  if (!list.length) return [];
  if (!(target > 0)) {
    return [{ start: 0, end: list.length, duration: rangeDuration(list, 0, list.length) }];
  }
  const parts = [];
  let start = 0;
  let acc = 0;
  for (let i = 0; i < list.length; i++) {
    acc += segmentDuration(list[i]);
    if (acc >= target || i === list.length - 1) {
      parts.push({ start: start, end: i + 1, duration: acc });
      start = i + 1;
      acc = 0;
    }
  }
  return parts;
}

function describeSplit(segments, split) {
  const list = Array.isArray(segments) ? segments : [];
  const normalized = normalizeSplitRequest(split);
  const wholeDuration = rangeDuration(list, 0, list.length);
  const whole = [{ start: 0, end: list.length, duration: wholeDuration }];
  if (!normalized) {
    return { applied: false, mode: '', value: 0, parts: whole, reason: '' };
  }
  let parts;
  if (normalized.mode === 'duration') {
    parts = splitRangesByDuration(list, normalized.minutes * 60);
  } else {
    parts = splitRangesByCount(list.length, normalized.count).map(part => ({
      start: part.start,
      end: part.end,
      duration: rangeDuration(list, part.start, part.end)
    }));
  }
  const value = normalized.mode === 'duration' ? normalized.minutes : normalized.count;
  if (parts.length <= 1) {
    const reason = normalized.mode === 'duration'
      ? (wholeDuration <= 0 ? '播放列表没有时长信息，仍输出一个视频' : '不足一个时长周期，仍输出一个视频')
      : '不足一个分片周期，仍输出一个视频';
    return { applied: false, mode: normalized.mode, value: value, parts: parts.length ? parts : whole, reason: reason };
  }
  return { applied: true, mode: normalized.mode, value: value, parts: parts, reason: '' };
}

function splitPartName(taskName, index, count) {
  const total = Math.max(1, Number(count) || 1);
  const width = Math.max(2, String(total).length);
  const label = String(index + 1).padStart(width, '0');
  return String(taskName) + '_第' + label + '段';
}

function shouldExpandSplit(object) {
  if (!object || object.id != null || object.splitPart) return false;
  return normalizeSplitRequest(object.split) != null;
}

function buildSplitJobs(object, segments, allocate) {
  const source = object || {};
  const plan = describeSplit(segments, source.split);
  if (!plan.applied) return { plan: plan, jobs: [source] };
  const baseId = typeof allocate === 'function' ? allocate(plan.parts.length) : Date.now();
  const rawName = source.taskName != null ? String(source.taskName).trim() : '';
  const baseName = rawName || String(baseId);
  const jobs = plan.parts.map((part, index) => Object.assign({}, source, {
    id: baseId + index,
    taskName: splitPartName(baseName, index, plan.parts.length),
    url: source.url,
    splitPart: {
      start: part.start,
      end: part.end,
      index: index,
      count: plan.parts.length,
      mode: plan.mode,
      value: plan.value
    }
  }));
  return { plan: plan, jobs: jobs };
}

function segmentIvIndex(item) {
  if (item && item.sequence != null && item.sequence !== '') {
    const sequence = Number(item.sequence);
    if (Number.isFinite(sequence)) return sequence;
  }
  const idx = Number(item && item.idx);
  return Number.isFinite(idx) ? idx : 0;
}

function partBounds(total, splitPart) {
  const count = Math.max(0, Number(total) || 0);
  if (!splitPart) return { start: 0, end: count };
  let start = Math.floor(Number(splitPart.start));
  let end = Math.floor(Number(splitPart.end));
  if (!Number.isFinite(start) || start < 0) start = 0;
  if (!Number.isFinite(end)) end = count;
  if (start > count) start = count;
  if (end < start) end = start;
  if (end > count) end = count;
  return { start: start, end: end };
}

function formatSplitNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
  return String(Math.round(n * 1000) / 1000);
}

function splitStatusText(countSeg, durationText, plan) {
  const head = `点播资源解析成功，有 ${countSeg} 个片段，时长：${durationText}，`;
  if (plan && plan.applied) {
    const rule = plan.mode === 'duration'
      ? `每 ${formatSplitNumber(plan.value)} 分钟`
      : `每 ${formatSplitNumber(plan.value)} 个分片`;
    return `${head}已按${rule}拆成 ${plan.parts.length} 个视频，即将开始缓存...`;
  }
  if (plan && plan.reason) return `${head}${plan.reason}，即将开始缓存...`;
  return `${head}即将开始缓存...`;
}

function inspectSegments(dir, total, fsLike) {
  const pending = [];
  let downloaded = 0;
  const count = Number(total) || 0;
  for (let i = 0; i < count; i++) {
    const filpath = path.join(dir, segmentFileName(i));
    let exists = false;
    let size = 0;
    try {
      exists = fsLike.existsSync(filpath);
      if (exists) size = fsLike.statSync(filpath).size;
    } catch (error) {
      exists = false;
    }
    if (exists && size > 0) downloaded++;
    else pending.push(i);
  }
  return { downloaded, pending };
}

// 每次开始递增代际。停止也会递增，因此旧队列即使看到 globalCond 又变回 true，也不会继续写状态。
function createRunRegistry() {
  const globalCond = {};
  const runGen = {};
  const runTail = {};

  function key(id) {
    return String(id);
  }

  function isRunning(id) {
    return globalCond[key(id)] === true;
  }

  function isActive(id, gen) {
    const k = key(id);
    return globalCond[k] === true && runGen[k] === gen;
  }

  function begin(id) {
    const k = key(id);
    const gen = (runGen[k] || 0) + 1;
    runGen[k] = gen;
    globalCond[k] = true;
    const prev = runTail[k] || Promise.resolve();
    let resolveDone;
    const done = new Promise(resolve => {
      resolveDone = resolve;
    });
    runTail[k] = prev.then(() => done, () => done);
    return {
      id: id,
      gen: gen,
      prev: prev,
      isActive() {
        return isActive(id, gen);
      },
      finish() {
        resolveDone();
        if (runGen[k] === gen) globalCond[k] = false;
      }
    };
  }

  function stop(id) {
    const k = key(id);
    globalCond[k] = false;
    runGen[k] = (runGen[k] || 0) + 1;
  }

  function deactivate(id) {
    globalCond[key(id)] = false;
  }

  function initIdle(id) {
    const k = key(id);
    if (globalCond[k] == null) globalCond[k] = false;
  }

  return {
    globalCond: globalCond,
    isRunning: isRunning,
    isActive: isActive,
    begin: begin,
    stop: stop,
    deactivate: deactivate,
    initIdle: initIdle
  };
}

module.exports = {
  isCompletedStatus,
  isFailedStatus,
  isInProgressStatus,
  videoRank,
  stoppedStatus,
  normalizeVideo,
  dedupeVideos,
  normalizeVideoList,
  startStopLabel,
  isStartStopDisabled,
  segmentFileName,
  inspectSegments,
  createRunRegistry,
  isTransientNetworkError,
  reconnectStatus,
  markReconnect,
  segmentFailureAction,
  createReconnectGate,
  segmentDuration,
  normalizeSplitRequest,
  describeSplit,
  splitPartName,
  shouldExpandSplit,
  buildSplitJobs,
  segmentIvIndex,
  partBounds,
  formatSplitNumber,
  splitStatusText
};
