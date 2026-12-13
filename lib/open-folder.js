const path = require('path');

// 合并成功后，成品 mp4 会被挪到存储根目录。勾选「删除TS片段」（默认开启）时，任务目录会跟着被删掉。
// 按钮原来只把 video.dir 交给 shell.openExternal。Electron 45 里这不是打开本地目录的接口：
// 路径不是 URL，Linux 上 Promise 仍会 resolve，失败分支里的 readdirSync 在目录已删除时直接抛错。
// 所以下载过程中目录还在，有机会打开；完成后目录没了，点击就没反应。
// 只对仍然存在的目录调用 shell.openPath：下载中打开任务目录，完成后打开成品所在目录。

function folderTargetFromArg(arg, videos) {
  if (arg && typeof arg === 'object') {
    return {
      dir: arg.dir ? String(arg.dir) : '',
      videopath: arg.videopath ? String(arg.videopath) : '',
      state: arg.state ? String(arg.state) : ''
    };
  }
  const list = Array.isArray(videos) ? videos : [];
  let found = null;
  list.forEach(video => {
    if (!video || String(video.id) !== String(arg)) return;
    if (!found || taskScore(video) >= taskScore(found)) found = video;
  });
  if (found && (found.dir || found.videopath)) {
    return {
      dir: found.dir ? String(found.dir) : '',
      videopath: found.videopath ? String(found.videopath) : '',
      state: found.state ? String(found.state) : ''
    };
  }
  return arg == null ? '' : String(arg);
}

function taskScore(video) {
  let score = 0;
  if (video.state === 'completed') score += 2;
  if (video.videopath) score += 1;
  return score;
}

function asTarget(input) {
  if (input && typeof input === 'object') return folderTargetFromArg(input);
  return { dir: input == null ? '' : String(input), videopath: '', state: '' };
}

function safeStat(fsLike, target) {
  if (!target) return null;
  try {
    if (!fsLike.existsSync(target)) return null;
    return fsLike.statSync(target);
  } catch (error) {
    return null;
  }
}

function isDirectory(fsLike, target) {
  const stat = safeStat(fsLike, target);
  return Boolean(stat && stat.isDirectory());
}

function isFile(fsLike, target) {
  const stat = safeStat(fsLike, target);
  return Boolean(stat && stat.isFile());
}

function parentDirectory(target) {
  if (!target) return '';
  const parent = path.dirname(target);
  if (!parent || parent === target) return '';
  return parent;
}

function resolveFolderTarget(input, fsLike) {
  const target = asTarget(input);
  const dirExists = isDirectory(fsLike, target.dir);
  const fileExists = isFile(fsLike, target.videopath);
  // 已完成，或任务目录已经被删掉时，打开成品所在的目录，而不是已经删除的任务目录。
  if (fileExists && (target.state === 'completed' || !dirExists)) {
    const parent = parentDirectory(target.videopath);
    if (isDirectory(fsLike, parent)) return { action: 'open', path: parent };
  }
  if (dirExists) return { action: 'open', path: target.dir };
  const parents = [parentDirectory(target.videopath), parentDirectory(target.dir)];
  for (let i = 0; i < parents.length; i++) {
    if (parents[i] && isDirectory(fsLike, parents[i])) {
      return { action: 'open', path: parents[i] };
    }
  }
  return null;
}

function reveal(shell, target) {
  shell.showItemInFolder(path.normalize(target));
}

async function openFolder(arg, deps) {
  const settings = deps || {};
  const fsLike = settings.fs;
  const shell = settings.shell;
  const logger = settings.logger || { error() {} };
  const choice = resolveFolderTarget(folderTargetFromArg(arg, settings.videos), fsLike);
  if (!choice || !shell) {
    logger.error('open folder failed: ' + JSON.stringify(arg));
    return false;
  }
  const normalized = path.normalize(choice.path);
  let errorText = '';
  try {
    const result = await shell.openPath(normalized);
    errorText = result ? String(result) : '';
  } catch (error) {
    errorText = error && error.message ? error.message : String(error);
  }
  if (!errorText) return true;
  logger.error(`openPath Error:${normalized} ${errorText}`);
  try {
    const names = fsLike.readdirSync(normalized);
    const file = (names || []).find(name => isFile(fsLike, path.join(normalized, name)));
    if (file) {
      reveal(shell, path.join(normalized, file));
      return true;
    }
  } catch (error) {
    logger.error(error);
  }
  try {
    reveal(shell, normalized);
    return true;
  } catch (error) {
    logger.error(error);
    return false;
  }
}

module.exports = {
  folderTargetFromArg,
  resolveFolderTarget,
  openFolder
};
