const path = require('path');
const childProcess = require('child_process');

// 合并成功后，成品 mp4 会被挪到存储根目录。勾选「删除TS片段」（默认开启）时，任务目录会跟着被删掉。
// 按钮原来只把 video.dir 交给 shell.openExternal。Electron 45 里这不是打开本地目录的接口：
// 路径不是 URL，Linux 上 Promise 仍会 resolve，失败分支里的 readdirSync 在目录已删除时直接抛错。
// 所以下载过程中目录还在，有机会打开；完成后目录没了，点击就没反应。
// 选目录的规则不变：下载中打开任务目录，完成后（或任务目录已经删掉）打开成品所在目录。
//
// Windows 上 shell.openPath 对目录会走到 Chromium 的 OpenFolderViaShell，动词是 explore，
// 类名是 folder。这会套用 Folder\shell\explore 的 LaunchExplorerFlags，左侧目录树会被展开到
// 当前文件夹，即使用户没有打开「扩展到当前文件夹」（NavPaneExpandToCurrentFolder 缺省就是不展开）。
// shell.showItemInFolder 则是 SHOpenFolderAndSelectItems，等价于 explorer /select，打开的是父目录。
// 这里改为直接启动 explorer.exe，只把目录本身传进去，不带 /e、/select，也不走 explore 动词。
// macOS / Linux 仍用 shell.openPath，失败时再 showItemInFolder。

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

function looksLikeWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function windowsExplorerTarget(folderPath) {
  const raw = String(folderPath || '');
  if (!looksLikeWindowsPath(raw)) return raw;
  let target = path.win32.normalize(raw);
  if (/^[A-Za-z]:\\$/.test(target)) return target;
  return target.replace(/\\+$/, '');
}

// explorer.exe 用逗号和等号拆字段，双引号才能把它们留在路径里。
// 目录参数带一个结尾分隔符，并且整个字段加引号。结尾反斜杠必须原样传给 explorer：
// 不用 windowsVerbatimArguments 的话，libuv 会把引号前的反斜杠再转义一次，
// 带空格的路径会被 explorer 当成打不开，退回文档目录。
function explorerDirectoryArgument(target) {
  const windows = looksLikeWindowsPath(target);
  let directory = target;
  if (!directory.endsWith('\\') && !directory.endsWith('/')) {
    directory += windows ? '\\' : '/';
  }
  return '"' + directory.replace(/"/g, '""') + '"';
}

function explorerExecutable() {
  const root = process.env.SystemRoot || process.env.WINDIR || '';
  if (/^[A-Za-z]:[\\/]/.test(root)) {
    return path.win32.join(root.replace(/\//g, '\\'), 'explorer.exe');
  }
  return 'explorer.exe';
}

function windowsExplorerCommand(folderPath) {
  const target = windowsExplorerTarget(folderPath);
  return {
    file: explorerExecutable(),
    target: target,
    args: [explorerDirectoryArgument(target)],
    options: {
      windowsVerbatimArguments: true,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    }
  };
}

function windowsFileUrl(folderPath) {
  const target = windowsExplorerTarget(folderPath);
  if (target.startsWith('\\\\')) {
    const parts = target.replace(/\\+$/, '').slice(2).split('\\').filter(Boolean).map(encodeURIComponent);
    return 'file://' + parts.join('/');
  }
  if (/^[A-Za-z]:\\/.test(target) || /^[A-Za-z]:$/.test(target)) {
    const trimmed = /^[A-Za-z]:\\$/.test(target) ? target : target.replace(/\\+$/, '');
    const parts = trimmed.split('\\').map(part => /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part));
    return 'file:///' + parts.join('/');
  }
  const absolute = target.startsWith('/') ? target : '/' + target;
  const encoded = absolute.split('/').map(part => encodeURIComponent(part)).join('/');
  return 'file://' + encoded;
}

function spawnExplorer(spawnImpl, command) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command.file, command.args, command.options);
    } catch (error) {
      resolve({ ok: false, error: error });
      return;
    }
    if (!child || typeof child.once !== 'function') {
      resolve({ ok: false, error: new Error('explorer spawn failed') });
      return;
    }
    let settled = false;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok: ok, error: error });
    };
    // explorer.exe 交给已经在跑的资源管理器后会马上退出，而且退出码经常是 1。
    // 进程能启动就是成功，不能把退出码当成打开失败。
    child.once('error', (error) => finish(false, error));
    child.once('spawn', () => {
      if (typeof child.unref === 'function') child.unref();
      finish(true);
    });
  });
}

function reveal(shell, target) {
  shell.showItemInFolder(path.normalize(target));
}

async function openWithDefaultShell(normalized, shell, fsLike, logger) {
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

async function openOnWindows(normalized, settings) {
  const logger = settings.logger || { error() {} };
  const shell = settings.shell;
  const spawnImpl = settings.spawn || childProcess.spawn;
  const command = windowsExplorerCommand(normalized);
  let launched = false;
  let errorText = '';
  try {
    const result = await spawnExplorer(spawnImpl, command);
    launched = Boolean(result && result.ok);
    if (!launched) {
      const error = result && result.error;
      errorText = error && error.message ? error.message : String(error || '');
    }
  } catch (error) {
    errorText = error && error.message ? error.message : String(error);
  }
  if (launched) return true;
  logger.error(`explorer Error:${command.target} ${errorText}`);
  // 打不开 explorer.exe 时用 open 动词打开 file URL。
  // 不再退回 shell.openPath（explore）或 showItemInFolder（/select）。
  if (!shell || typeof shell.openExternal !== 'function') return false;
  const url = windowsFileUrl(command.target);
  try {
    const result = await shell.openExternal(url);
    if (result) {
      logger.error(`openExternal Error:${url} ${result}`);
      return false;
    }
    return true;
  } catch (error) {
    logger.error(error);
    return false;
  }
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
  const platform = settings.platform || process.platform;
  if (platform === 'win32') return openOnWindows(normalized, settings);
  return openWithDefaultShell(normalized, shell, fsLike, logger);
}

module.exports = {
  folderTargetFromArg,
  resolveFolderTarget,
  windowsExplorerCommand,
  windowsFileUrl,
  openFolder
};
