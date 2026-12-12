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
  createRunRegistry
};
