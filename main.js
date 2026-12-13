const os = require('os')
const { app, BrowserWindow, Tray, ipcMain, shell, Menu, dialog, nativeImage, session } = require('electron');
if (process.env.M3U8_USER_DATA) {
  app.setPath('userData', process.env.M3U8_USER_DATA);
}
if (process.env.M3U8_REMOTE_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('remote-debugging-port', process.env.M3U8_REMOTE_DEBUG_PORT);
}
const isDev = require('electron-is-dev');
const { spawn } = require('child_process');
const path = require('path');
const { Parser } = require('m3u8-parser');
const fs = require('fs');
const async = require('async');
const dateFormat = require('dateformat');
const download = require('download');
const crypto = require('crypto');
const got = require('got');
const { Readable } = require('stream');
const ffmpeg = require('fluent-ffmpeg');
const package_self = require('./package.json');
const appInfo = package_self;
const winston = require('winston');
const nconf = require('nconf');
let ffmpegPath = process.env.M3U8_FFMPEG || require('ffmpeg-static');
const contextMenu = require('electron-context-menu');
const Aria2 = require('aria2');
const forever = require('forever-monitor');
const { HttpProxyAgent, HttpsProxyAgent } = require('hpagent');
const url = require('url');
const GA4 = require('./GA4');
const taskState = require('./lib/task-state');
const initSegment = require('./lib/init-segment');
const updateCheck = require('./lib/update-check');
const selfUpdate = require('./lib/self-update');
const openFolder = require('./lib/open-folder');

contextMenu({ showCopyImage: false, showCopyImageAddress: false, showInspectElement: false, showServices: false });

if (!isDev) {
  ffmpegPath = ffmpegPath.replace('app.asar/', '').replace('app.asar\\', '');
}

let isdelts = true;
let mainWindow = null;
let playerWindow = null;
let tray = null;
let AppTitle = 'M3U8-Downloader'
let firstHide = true;

var configVideos = [];
const registry = taskState.createRunRegistry();
const globalConfigDir = app.getPath('userData');
const globalConfigPath = path.join(globalConfigDir, 'config.json');
const globalConfigVideoPath = path.join(globalConfigDir, 'config_videos.json');
const aria2Dir = path.join(app.getAppPath(), "resource", "aria2", process.platform);
const aria2_app = path.join(aria2Dir, "aria2c.exe");
const aria2_config = path.join(aria2Dir, "aria2.conf");
let aria2Client = null;
let aria2Server = null;
let proxy_agent = null;

let globalConfigSaveVideoDir = '';
let splitIdCursor = 0;

function allocateSplitBase(count) {
  const clock = Date.now();
  const base = Math.max(clock, splitIdCursor);
  splitIdCursor = base + Math.max(1, Number(count) || 1);
  return base;
}

// 只在新建任务时用一次，用来决定要不要拆成多段。失败就交给原来的下载流程重试。
async function loadPlaylistForSplit(object) {
  let hlsSrc = object && object.url;
  if (!hlsSrc) return null;
  const headers = object.headers || {};
  let parser = new Parser();
  if (/^file:\/\/\//.test(hlsSrc)) {
    try {
      parser.push(fs.readFileSync(hlsSrc.replace(/^file:\/\/\//, '')));
      parser.end();
    } catch (error) {
      logger.error(error);
      return null;
    }
  } else {
    let redirects = 0;
    let loaded = false;
    for (let index = 0; index < 3 && !loaded; index++) {
      let response = null;
      try {
        response = await got(hlsSrc, {
          headers: headers,
          timeout: httpTimeout,
          retry: 0,
          agent: proxy_agent,
          https: { rejectUnauthorized: false }
        });
      } catch (error) {
        logger.error(error);
      }
      if (!(response && response.body != null && response.body != '')) continue;
      parser = new Parser();
      parser.push(response.body);
      parser.end();
      const manifest = parser.manifest || {};
      if ((!manifest.segments || !manifest.segments.length)
        && manifest.playlists && manifest.playlists.length >= 1
        && redirects < 5) {
        redirects += 1;
        hlsSrc = url.resolve(hlsSrc, manifest.playlists[0].uri);
        index = -1;
        continue;
      }
      loaded = true;
    }
  }
  const manifest = parser.manifest || {};
  if (!manifest.endList || !manifest.segments || !manifest.segments.length) return null;
  return { url: hlsSrc, segments: manifest.segments };
}

const httpTimeout = { socket: 600000, request: 600000, response: 600000 };

// download() 返回的是会触发 error 的流。断线时 got 还可能再抛一次，必须接住，否则进程会直接退出。
// retries 交给下面的断线等待，避免库内部在超长超时上连试几次才把错误交出来。
function downloadFile(uri, dir, options) {
  const task = download(uri, dir, Object.assign({ retries: 0 }, options || {}));
  if (task && typeof task.on === 'function') task.on('error', () => {});
  return task;
}

// 断线时和分片一样等待恢复。404 这类明确拒绝试几次后失败，避免把任务一直挂住。
async function fetchInitBytes(uri, byterange, hooks) {
  const settings = hooks || {};
  const active = settings.isActive;
  const wait = settings.wait;
  let lastError = null;
  let permanent = 0;
  while (true) {
    if (typeof active === 'function' && !active()) {
      const stopped = new Error('stopped');
      stopped.code = 'ESTOP';
      throw stopped;
    }
    try {
      return await initSegment.fetchResourceBytes(uri, {
        byterange: byterange,
        got: got,
        headers: settings.headers,
        timeout: httpTimeout,
        agent: proxy_agent,
        fs: fs
      });
    } catch (error) {
      lastError = error;
      logger.error(error);
      if (typeof active === 'function' && !active()) {
        const stopped = new Error('stopped');
        stopped.code = 'ESTOP';
        throw stopped;
      }
      if (taskState.isTransientNetworkError(error) && typeof wait === 'function') {
        const proceed = await wait();
        if (!proceed) {
          const stopped = new Error('stopped');
          stopped.code = 'ESTOP';
          throw stopped;
        }
        continue;
      }
      permanent += 1;
      if (permanent >= 3) throw lastError || error;
    }
  }
}

async function readInitializationBytes(map, playlistUrl, urlPrefix, hooks) {
  const uri = taskState.resolveMediaUri(playlistUrl, map && map.uri, urlPrefix);
  const bytes = await fetchInitBytes(uri, map && map.byterange, hooks);
  if (!bytes || !bytes.length) throw new Error('empty initialization segment');
  return bytes;
}

async function decryptInitialization(bytes, group, sequence, context) {
  const map = group && group.map;
  if (!taskState.initializationNeedsDecrypt(map)) return bytes;
  const keyInfo = map.key;
  const settings = context || {};
  let key = null;
  let iv = null;
  if (settings.myKeyIV) {
    const material = taskState.keyIvFromOverride(settings.myKeyIV, sequence);
    key = material.key;
    iv = material.iv;
  } else {
    if (!keyInfo.uri) throw new Error('encryption key uri missing');
    const aesPath = path.join(settings.dir, 'aes.key');
    if (taskState.fileSize(aesPath, fs) <= 0) {
      const keyUri = taskState.resolveMediaUri(settings.playlistUrl, keyInfo.uri, settings.urlPrefix);
      const keyBytes = await fetchInitBytes(keyUri, null, settings.hooks);
      if (!keyBytes || !keyBytes.length) throw new Error('empty encryption key');
      fs.writeFileSync(aesPath, keyBytes);
    }
    key = taskState.keyBufferFromMaterial(fs.readFileSync(aesPath));
    iv = taskState.ivBufferFromKey(keyInfo, sequence);
  }
  return taskState.decryptAesCbc(bytes, keyInfo.method, key, iv);
}

const referer = `https://tools.heisir.cn/M3U8Soft-Client?v=${package_self.version}`;

function transformConfig(config) {
  const result = []
  for (const [k, v] of Object.entries(config)) {
    if (v !== '') {
      result.push(`--${k}=${v}`)
    }
  }
  return result
}



// 单例应用程序
if (!app.requestSingleInstanceLock()) {
  app.quit()
  return
}

app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('disable-software-rasterizer')
app.commandLine.appendSwitch('disable-gpu-compositing')
app.commandLine.appendSwitch('disable-gpu-rasterization')
app.commandLine.appendSwitch('disable-gpu-sandbox')
app.commandLine.appendSwitch('--no-sandbox')
app.disableHardwareAcceleration();
app.on('second-instance', (event, argv, cwd) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    } else if (mainWindow.isVisible()) {
      mainWindow.focus()
    } else {
      mainWindow.show()
      mainWindow.focus()
    }
  } else {
    app.quit()
  }
})

const logger = winston.createLogger({
  level: 'debug',
  format: winston.format.combine(
    winston.format.timestamp({
      format: 'YYYY-MM-DD HH:mm:ss'
    }),
    winston.format.printf(info => `${info.timestamp} ${info.level}: ${info.message}` + (info.splat !== undefined ? `${info.splat}` : " "))
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: path.join(globalConfigDir, 'logs/error.log'), level: 'error' }),
    new winston.transports.File({ filename: path.join(globalConfigDir, 'logs/all.log') }),
  ],
});

if (!fs.existsSync(globalConfigDir)) {
  fs.mkdirSync(globalConfigDir, { recursive: true });
}

nconf.argv().env()
try {
  nconf.file({ file: globalConfigPath })
} catch (error) {
  logger.error('Please correct the mistakes in your configuration file: [%s].\n' + error, configFilePath)
}


process.on('uncaughtException', (err, origin) => {
  logger.error(`uncaughtException: ${err} | ${origin}`)
});
process.on('unhandledRejection', (reason, promise) => {
  logger.error(`unhandledRejection: ${promise} | ${reason}`)
});

logger.info(`\n\n----- ${appInfo.name} | v${appInfo.version} | ${os.platform()} -----\n\n`)

function createWindow() {
  // 创建浏览器窗口
  mainWindow = new BrowserWindow({
    width: 1024,
    height: 600,
    skipTaskbar: false,
    transparent: false, frame: false, resizable: true,
    webPreferences: {
      nodeIntegration: true,
      spellcheck: false,
      contextIsolation: false,
      sandbox: false,
      webSecurity: !isDev
    },
    icon: path.join(__dirname, 'resource/icon/logo.png'),
    alwaysOnTop: false,
    hasShadow: false,
  });
  mainWindow.setMenu(null)
  // 加载index.html文件
  mainWindow.loadFile(path.join(__dirname, 'start.html'));
  isDev && !process.env.M3U8_E2E && mainWindow.openDevTools();
  // 当 window 被关闭，这个事件会被触发。
  mainWindow.on('closed', () => {
    // 取消引用 window 对象，如果你的应用支持多窗口的话，
    // 通常会把多个 window 对象存放在一个数组里面，
    // 与此同时，你应该删除相应的元素。
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['referer'] = referer;
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });
}
function createPlayerWindow(src) {
  if (playerWindow == null) {
    // 创建浏览器窗口
    playerWindow = new BrowserWindow({
      width: 1024,
      height: 600,
      skipTaskbar: false,
      transparent: false, frame: false, resizable: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: true,
        sandbox: false
      },
      icon: path.join(__dirname, 'resource/icon/logo.png'),
      alwaysOnTop: false,
      hasShadow: false,
      parent: mainWindow
    });
    playerWindow.setMenu(null)
    playerWindow.on('closed', () => {
      // 取消引用 window 对象，如果你的应用支持多窗口的话，
      // 通常会把多个 window 对象存放在一个数组里面，
      // 与此同时，你应该删除相应的元素。
      logger.info('playerWindow close.')
      playerWindow = null;
    })
  }
  // 加载index.html文件
  playerWindow.loadFile(path.join(__dirname, 'player.html'), { search: "src=" + src });
}

function notifyTask(channel, video) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, video);
    }
  } catch (error) {
    logger.error(error);
  }
}

function persistVideos() {
  try {
    fs.writeFileSync(globalConfigVideoPath, JSON.stringify(configVideos));
  } catch (error) {
    logger.error(error);
  }
}

function findVideo(id) {
  let best = null;
  let bestRank = -1;
  const remove = [];
  configVideos.forEach(video => {
    if (video.id != id) return;
    const rank = taskState.videoRank(video);
    if (!best || rank >= bestRank) {
      if (best) remove.push(best);
      best = video;
      bestRank = rank;
    } else {
      remove.push(video);
    }
  });
  if (remove.length) {
    configVideos = configVideos.filter(video => remove.indexOf(video) < 0);
  }
  return best;
}

const updateSession = { declinedVersion: null, busy: false };

function windowsZipInstall() {
  return selfUpdate.canReplaceInstall({
    platform: process.platform,
    packaged: app.isPackaged,
    execPath: process.execPath
  });
}

function githubRequestOptions(timeout, headers) {
  const options = {
    timeout: timeout,
    retry: 0,
    https: { rejectUnauthorized: false },
    headers: headers
  };
  if (proxy_agent) options.agent = proxy_agent;
  return options;
}

async function checkUpdate() {
  try {
    // 已打包的 Windows zip 从本仓库的 GitHub Release 下载安装包并替换安装目录。
    // 未打包、macOS、Linux 仍只打开仓库页面。正在运行的 exe 不能原地覆盖，替换在退出后进行。
    if (windowsZipInstall()) {
      const helperReady = path.join(os.tmpdir(), 'm3u8-update-ready-' + process.pid);
      const helperCancel = path.join(os.tmpdir(), 'm3u8-update-cancel-' + process.pid);
      try { fs.unlinkSync(helperReady); } catch (error) {}
      try { fs.unlinkSync(helperCancel); } catch (error) {}
      const outcome = await selfUpdate.offerWindowsZipUpdate({
        localVersion: package_self.version,
        installDir: path.dirname(process.execPath),
        userDataDir: globalConfigDir,
        exeName: path.basename(process.execPath),
        got: got,
        apiOptions: githubRequestOptions(
          { socket: 10000, request: 10000, response: 10000 },
          {
            'user-agent': 'M3U8-Downloader/' + package_self.version,
            accept: 'application/vnd.github+json'
          }
        ),
        downloadOptions: githubRequestOptions(
          { socket: 60000, request: 600000 },
          {
            'user-agent': 'M3U8-Downloader/' + package_self.version,
            accept: 'application/octet-stream'
          }
        ),
        fs: fs,
        state: updateSession,
        applyMode: 'helper',
        pid: process.pid,
        ask: (message) => {
          if (!mainWindow || mainWindow.isDestroyed()) return null;
          return dialog.showMessageBoxSync(mainWindow, {
            type: 'question',
            buttons: ['Yes', 'No'],
            cancelId: 1,
            defaultId: 1,
            message: message
          }) === 0;
        },
        notify: (message) => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          dialog.showMessageBoxSync(mainWindow, {
            type: 'error',
            buttons: ['OK'],
            message: message
          });
        },
        onProgress: (value) => {
          try {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.setProgressBar(value == null || value < 0 ? -1 : value);
          } catch (error) {}
        },
        spawnHelper: (scriptPath) => selfUpdate.launchWindowsHelper(spawn, scriptPath)
      });
      if (outcome && outcome.action === 'exit') {
        updateSession.busy = true;
        try { if (aria2Server) aria2Server.stop(); } catch (error) {}
        const started = Date.now();
        const timer = setInterval(() => {
          let ready = false;
          try { ready = fs.existsSync(helperReady); } catch (error) { ready = false; }
          if (!ready && Date.now() - started < 8000) return;
          clearInterval(timer);
          if (ready) {
            try { fs.unlinkSync(helperReady); } catch (error) {}
            app.exit(0);
            return;
          }
          try { fs.writeFileSync(helperCancel, '1'); } catch (error) {}
          try {
            selfUpdate.recoverInstallDir({
              installDir: path.dirname(process.execPath),
              exeName: path.basename(process.execPath),
              userDataDir: globalConfigDir,
              fs: fs
            });
          } catch (error) {}
          updateSession.busy = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            dialog.showMessageBox(mainWindow, {
              type: 'error',
              buttons: ['OK'],
              message: selfUpdate.failureMessage('helper')
            });
          }
        }, 200);
      }
      return;
    }

    const remote = await updateCheck.fetchLatestPackage(got, null, {
      timeout: { socket: 10000, request: 10000, response: 10000 },
      retry: 0,
      https: {
        rejectUnauthorized: false
      }
    });
    if (!remote || !updateCheck.isNewerVersion(remote.version, package_self.version)) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (dialog.showMessageBoxSync(mainWindow, { type: 'question', buttons: ["Yes", "No"], message: `检测到新版本(${remote.version})，是否要打开升级页面，下载最新版` }) == 0) {
      shell.openExternal(updateCheck.REPO_PAGE_URL);
    }
  } catch (error) {
    // 更新地址不可达或返回的不是发布信息时保持安静，避免每 10 分钟刷一条 error。
  }
}
app.on('ready', () => {

  createWindow();
  let iconImg = nativeImage.createFromPath(path.join(__dirname, 'resource', 'icon', 'logo.png'));
  tray = new Tray(iconImg.resize({ width: 20, height: 20 }));
  tray.setTitle(AppTitle);
  tray.setToolTip(AppTitle);
  tray.on("double-click", () => {
    mainWindow.show();
  });

  tray.on("double-click", () => {
    mainWindow.show();
  });
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      type: 'normal',
      click: () => {
        mainWindow.show();
      }
    },
    {
      type: 'separator'
    },
    {
      label: '退出',
      type: 'normal',
      click: () => {

        aria2Server && aria2Server.stop();
        if (playerWindow) {
          playerWindow.close();
        }
        mainWindow.close();
        setTimeout(() => { app.quit() }, 2000);
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
  try {
    const loaded = JSON.parse(fs.readFileSync(globalConfigVideoPath));
    const normalized = taskState.normalizeVideoList(loaded);
    configVideos = normalized.videos;
    let dirty = normalized.changed;
    configVideos.forEach(video => {
      registry.initIdle(video.id);
      if (video.isLiving || video.state === 'completed' || !video.dir || !video.segment_total) return;
      try {
        const plan = taskState.inspectSegments(video.dir, video.segment_total, fs);
        if (video.segment_downloaded !== plan.downloaded) {
          video.segment_downloaded = plan.downloaded;
          dirty = true;
        }
        if (video.state === 'stopped') {
          const nextStatus = taskState.stoppedStatus(video);
          if (video.status !== nextStatus) {
            video.status = nextStatus;
            dirty = true;
          }
        }
      } catch (error) {
        logger.error(error);
      }
    });
    if (dirty) persistVideos();
  } catch (error) {
    if (!error || error.code !== 'ENOENT') logger.error(error);
  }

  globalConfigSaveVideoDir = nconf.get('SaveVideoDir');

  const config_proxy = nconf.get('config_proxy');
  proxy_agent = config_proxy ? {
    http: new HttpProxyAgent({
      keepAlive: true,
      keepAliveMsecs: 1000,
      maxSockets: 256,
      maxFreeSockets: 256,
      scheduling: 'lifo',
      proxy: config_proxy
    }),
    https: new HttpsProxyAgent({
      keepAlive: true,
      keepAliveMsecs: 1000,
      maxSockets: 256,
      maxFreeSockets: 256,
      scheduling: 'lifo',
      proxy: config_proxy
    })
  } : null;

  // 上次升级如果在换目录时中断，先把 .__old 里的程序搬回来。设置目录不在这里。
  if (windowsZipInstall()) {
    try {
      selfUpdate.recoverInstallDir({
        installDir: path.dirname(process.execPath),
        exeName: path.basename(process.execPath),
        userDataDir: globalConfigDir,
        fs: fs
      });
    } catch (error) {
      logger.error(error);
    }
  }

  //百度统计代码
  (async () => {
    try {
      checkUpdate();
      setInterval(checkUpdate, 600000);
    } catch (error) {
      logger.error(error)
    }
  })();
  GA4.sendEvent('open', { time: dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss") });
  return;

  const EMPTY_STRING = '';
  const systemConfig = {
    'all-proxy': EMPTY_STRING,
    'allow-overwrite': false,
    'auto-file-renaming': true,
    'check-certificate': false,
    'continue': false,
    'dir': app.getPath('downloads'),
    'max-concurrent-downloads': 120,
    'max-connection-per-server': 5,
    'max-download-limit': 0,
    'max-overall-download-limit': 0,
    'max-overall-upload-limit': '256K',
    'min-split-size': '1M',
    'no-proxy': EMPTY_STRING,
    'pause': true,
    'rpc-listen-port': 16801,
    'rpc-secret': EMPTY_STRING,
    'seed-ratio': 1,
    'seed-time': 60,
    'split': 10,
    'user-agent': 'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.61 Safari/537.36Transmission/2.94'
  }

  let cmds = [aria2_app, `--conf-path=${aria2_config}`];
  cmds = [...cmds, ...transformConfig(systemConfig)];
  logger.debug(cmds.join(' '));

  let instance = forever.start(cmds, {
    max: 10,
    parser: function (command, args) {
      logger.debug(command, args);
      return {
        command: command,
        args: args
      }
    },
    silent: false
  });
  instance.on('start', function (process, data) {
    let aria2 = new Aria2({ port: 16801 });
    aria2.open();
    aria2.on('close', (e) => {
      console.log('----aria2 connect close----');
      setTimeout(() => aria2.open(), 100);
    });
    aria2.on("onDownloadComplete", downloadComplete);
    aria2Client = aria2;

    setInterval(() => {
      aria2Client.call('getGlobalStat').then((result) => {
        if (result && result['downloadSpeed']) {
          var _speed = '';
          var speed = parseInt(result['downloadSpeed']);
          _speed = (speed < 1024 * 1024) ? Math.round(speed / 1024) + ' KB/s' : (speed / 1024 / 1024).toFixed(2) + ' MiB/s'
          mainWindow.webContents.send('notify-download-speed', _speed);
        }
      });
    }, 1500);
  });
  aria2Server = instance;
});

function downloadComplete(e) {
  console.log('---- aria2 downloadComplete ----');
  var gid = e[0]['gid'];

  console.log(gid);
}

// 当全部窗口关闭时退出。
app.on('window-all-closed', async () => {

  console.log('window-all-closed')
  let HMACCOUNT = nconf.get('HMACCOUNT');
  HMACCOUNT && await got(`http://hm.baidu.com/hm.gif?cc=1&ck=1&cl=24-bit&ds=1920x1080&vl=977&et=0&ja=0&ln=zh-cn&lo=0&rnd=0&si=300991eff395036b1ba22ae155143ff3&v=1.2.74&lv=1&sn=0&r=0&ww=1920&ct=!!&tt=M3U8Soft-Client`, { headers: { "Referer": referer, "Cookie": "HMACCOUNT=" + HMACCOUNT } });

  // 在 macOS 上，除非用户用 Cmd + Q 确定地退出，
  // 否则绝大部分应用及其菜单栏会保持激活。
  if (process.platform !== 'darwin') {
    tray && tray.destroy();
    tray = null;
    app.quit();
  };
})

app.on('activate', () => {
  // 在macOS上，当单击dock图标并且没有其他窗口打开时，
  // 通常在应用程序中重新创建一个窗口。
  if (mainWindow === null) {
    createWindow()
  }
  else {
    mainWindow.show();
  }
})

ipcMain.on("hide-windows", function () {
  if (mainWindow != null) {
    mainWindow.hide();

    if (firstHide && tray) {
      tray.displayBalloon({
        icon: path.join(__dirname, 'resource/icon/logo-512.png'),
        title: "提示",
        content: "我隐藏到这里了哦，双击我显示主窗口！"
      });
      firstHide = false;
    }
  }
});

ipcMain.on('get-version', function (event, arg) {
  event.sender.send('get-version-reply', package_self.version);
});

ipcMain.on('get-all-videos', function (event, arg) {

  event.sender.send('get-all-videos-reply', configVideos);
});

ipcMain.on('open-log-dir', function (event, arg) {
  showDirInExploer(path.join(globalConfigDir, 'logs'))
});

ipcMain.on('task-clear', async function (event, object) {
  configVideos.forEach((video) => {
    registry.stop(video.id);
  })
  configVideos = [];
  persistVideos();
});

ipcMain.on('task-add', async function (event, object) {
  logger.info(JSON.stringify(object));
  let hlsSrc = object.url;
  let _headers = {};
  if (object.headers) {
    let __ = object.headers.match(/(.*?): ?(.*?)(\n|\r|$)/g);
    __ && __.forEach((_) => {
      let ___ = _.match(/(.*?): ?(.*?)(\n|\r|$)/i);
      ___ && (_headers[___[1]] = ___[2]);
    });
  }

  let mes = hlsSrc.match(/^https?:\/\/[^/]*/);
  let _hosts = '';
  if (mes && mes.length >= 1) {
    _hosts = mes[0];

    if (_headers['Origin'] == null && _headers['origin'] == null) {
      _headers['Origin'] = _hosts;
    }
    if (_headers['Referer'] == null && _headers['referer'] == null) {
      _headers['Referer'] = _hosts;
    }
  }

  object.headers = _headers;

  let info = '解析资源失败！';
  let code = -1;

  let parser = new Parser();
  if (/^file:\/\/\//g.test(hlsSrc)) {
    parser.push(fs.readFileSync(hlsSrc.replace(/^file:\/\/\//g, '')));
    parser.end();
  }
  else {
    for (let index = 0; index < 3; index++) {
      logger.info(`got ${hlsSrc} index:${index}`);
      let response = null;
      try {
        response = await got(hlsSrc, {
          headers: _headers, timeout: httpTimeout, agent: proxy_agent, https: {
            rejectUnauthorized: false
          }
        });
      } catch (error) {
        logger.error(error);
      }
      {
        if (response && response.body != null
          && response.body != '') {
          parser.push(response.body);
          parser.end();

          if (!parser.manifest.segments || !parser.manifest.segments.length
            && parser.manifest.playlists && parser.manifest.playlists.length && parser.manifest.playlists.length >= 1) {
            hlsSrc = url.resolve(hlsSrc, parser.manifest.playlists[0].uri);
            logger.info(`redirect ${parser.manifest.playlists[0].uri} to ${hlsSrc} index:${index}`);
            object.url = hlsSrc;
            parser = new Parser();
            index = 0;
            continue;
          }
          break;
        }
      }
    }
  }

  let count_seg = parser.manifest.segments.length;
  if (count_seg > 0) {
    code = 0;
    if (parser.manifest.endList) {
      let duration = 0;
      parser.manifest.segments.forEach(segment => {
        duration += Number(segment.duration) || 0;
      });
      const plan = taskState.describeSplit(parser.manifest.segments, object.split);
      info = taskState.splitStatusText(count_seg, formatTime(duration), plan);
      startDownload(object);
    }
    else {
      info = taskState.normalizeSplitRequest(object.split)
        ? `直播资源解析成功，直播录制不支持拆分，即将开始缓存...`
        : `直播资源解析成功，即将开始缓存...`;
      startDownloadLive(object);
    }
  }
  else if (parser.manifest.playlists && parser.manifest.playlists.length && parser.manifest.playlists.length >= 1) {
    code = 1;
    event.sender.send('task-add-reply', { code: code, message: '', playlists: parser.manifest.playlists });
    return;
  }
  event.sender.send('task-add-reply', { code: code, message: info });
});


ipcMain.on('task-add-muti', async function (event, object) {
  logger.info(object);
  let m3u8_urls = object.m3u8_urls;
  let _headers = {};
  if (object.headers) {
    let __ = object.headers.match(/(.*?): ?(.*?)(\n|\r|$)/g);
    __ && __.forEach((_) => {
      let ___ = _.match(/(.*?): ?(.*?)(\n|\r|$)/i);
      ___ && (_headers[___[1]] = ___[2]);
    });
  }

  let info = '解析资源失败！';
  let code = -1;
  let iidx = 0;
  m3u8_urls.split(/\r|\n/g).forEach(urls => {
    if (urls != '') {
      let _obj = {
        url: '',
        headers: object.headers,
        myKeyIV: '',
        taskName: '',
        taskIsDelTs: object.taskIsDelTs,
        url_prefix: '',
        split: object.split
      };
      if (/-{4}/.test(urls)) {
        let __ = urls.split('----');
        if (__ && __.length >= 2) {
          if (__[0]) {
            _obj.url = __[0];
            if (__[1]) {
              _obj.taskName = __[1];
            }
          }
        }
      }
      else {
        _obj.url = urls;
      }

      if (_obj.url) {

        let mes = _obj.url.match(/^https?:\/\/[^/]*/);
        let _hosts = '';
        if (mes && mes.length >= 1) {
          _hosts = mes[0];

          if (_headers['Origin'] == null && _headers['origin'] == null) {
            _headers['Origin'] = _hosts;
          }
          if (_headers['Referer'] == null && _headers['referer'] == null) {
            _headers['Referer'] = _hosts;
          }
        }

        _obj.headers = _headers;

        startDownload(_obj, iidx);
        iidx = iidx + 1;
      }
    }
  })
  info = taskState.normalizeSplitRequest(object.split)
    ? `批量添加成功，将按拆分设置分别下载...`
    : `批量添加成功，正在下载...`;
  event.sender.send('task-add-reply', { code: 0, message: info });
});

class QueueObject {
  constructor() {
    this.segment = null;
    this.url = '';
    this.url_prefix = '';
    this.headers = '';
    this.myKeyIV = '';
    this.id = 0;
    this.idx = 0;
    this.dir = '';
    this.then = this.catch = this.fail = null;
    this.isActive = null;
    this.retry = 0;
    this.permanentRetries = 0;
    this.lastError = null;
    this.waitReconnect = null;
    this.requeue = null;
    this._settled = false;
  }
  taskActive() {
    return typeof this.isActive !== 'function' || this.isActive();
  }
  async settleSegment(filpath) {
    if (this._settled) return;
    this._settled = true;
    if (!this.taskActive()) return;
    let ready = false;
    try {
      ready = fs.existsSync(filpath) && fs.statSync(filpath).size > 0;
    } catch (error) {
      ready = false;
    }
    if (ready) {
      this.lastError = null;
      this.then && this.then();
      return;
    }
    const decision = taskState.segmentFailureAction(this.lastError, this.permanentRetries || 0);
    this.permanentRetries = decision.permanentRetries;
    if (!this.taskActive()) return;
    if (decision.action === 'fail') {
      logger.info(`URL:${this.url} | ${this.segment && this.segment.uri} download failed`);
      this.fail && this.fail('多次尝试，下载片段失败');
      return;
    }
    if (decision.action === 'reconnect') {
      const proceed = this.waitReconnect ? await this.waitReconnect() : false;
      if (!proceed || !this.taskActive()) return;
    }
    if (this.requeue) this.requeue(this);
  }
  async callback(_callback) {
    let filpath = '';
    try {
      this._settled = false;
      if (!this.taskActive()) return;

      let partent_uri = this.url.replace(/([^\/]*\?.*$)|([^\/]*$)/g, '');
      let segment = this.segment;
      let uri_ts = '';
      if (/^http.*/.test(segment.uri)) {
        uri_ts = segment.uri;
      }
      else if (/^http/.test(this.url) && /^\/.*/.test(segment.uri)) {
        let mes = this.url.match(/^https?:\/\/[^/]*/);
        if (mes && mes.length >= 1) {
          uri_ts = mes[0] + segment.uri;
        }
        else {
          uri_ts = partent_uri + (partent_uri.endsWith('/') || segment.uri.startWith('/') ? '' : "/") + segment.uri;
        }
      }
      else if (/^http.*/.test(this.url)) {
        uri_ts = partent_uri + (partent_uri.endsWith('/') || segment.uri.startWith('/') ? '' : "/") + segment.uri;
      }
      else if (/^file:\/\/\//.test(this.url) && !this.url_prefix) {
        let fileDir = this.url.replace('file:///', '').replace(/[^\\/]{1,}$/, '');
        uri_ts = path.join(fileDir, segment.uri);
        if (!fs.existsSync(uri_ts)) {
          var me = segment.uri.match(/[^\\\/\?]{1,}\?|$/i);
          if (me && me.length > 1) {
            uri_ts = path.join(fileDir, me[0].replace(/\?$/, ''));
          }
          if (!fs.existsSync(uri_ts)) {
            this.fail && this.fail('下载失败，请检查链接有效性');
            return;
          }
        }
        uri_ts = "file:///" + uri_ts
      }
      else if (/^file:\/\/\//.test(this.url) && this.url_prefix) {
        uri_ts = this.url_prefix + (this.url_prefix.endsWith('/') || segment.uri.startWith('/') ? '' : "/") + segment.uri;
      }

      let filename = `${((this.idx + 1) + '').padStart(6, '0')}.ts`;
      filpath = path.join(this.dir, filename);
      let filpath_dl = path.join(this.dir, filename + ".dl");

      logger.debug(`2 ${segment.uri}`, `${filename}`);

      //检测文件是否存在。连接被重置或超时只快速试两次，然后进入断线等待，避免把任务判失败。
      let transientHits = 0;
      for (let index = 0; index < 3 && !fs.existsSync(filpath); index++) {
        if (!this.taskActive()) break;
        // 下载的时候使用.dl后缀的文件名，下载完成后重命名
        let that = this;

        if (/^file:\/\/\//.test(uri_ts)) {
          fs.copyFileSync(uri_ts.replace(/^file:\/\/\//, ''), filpath_dl);
        }
        else {

          var _headers = [];
          if (that.headers) {
            for (var _key in that.headers) {
              _headers.push(_key + ": " + that.headers[_key])
            }
          }
          //aria2Client && aria2Client.call("addUri", [uri_ts], { dir:that.dir, out: filename + ".dl", split: "16", header: _headers});
          //break;
          await downloadFile(uri_ts, that.dir, { filename: filename + ".dl", timeout: httpTimeout, headers: that.headers, agent: proxy_agent }).catch((err) => {
            logger.error(err)
            that.lastError = err;
            if (fs.existsSync(filpath_dl)) fs.unlinkSync(filpath_dl);
          });
        }
        // 已经下完的片段照常落盘。停止只是不再排队，避免重新开始时把这些分片再请求一遍。
        if (fs.existsSync(filpath_dl) && fs.statSync(filpath_dl).size <= 0) {
          fs.unlinkSync(filpath_dl);
        }
        if (!fs.existsSync(filpath_dl)) {
          if (!this.taskActive()) break;
          if (taskState.isTransientNetworkError(that.lastError)) {
            transientHits++;
            if (transientHits >= 2) break;
          }
          continue;
        }

        if (segment.key != null && segment.key.method != null) {
          //标准解密TS流
          let aes_path = path.join(this.dir, "aes.key");
          if (!this.myKeyIV && !fs.existsSync(aes_path)) {
            let key_uri = segment.key.uri;
            if (/^http/.test(this.url) && !/^http.*/.test(key_uri) && !/^\/.*/.test(key_uri)) {
              key_uri = partent_uri + key_uri;
            }
            else if (/^http/.test(this.url) && /^\/.*/.test(key_uri)) {
              let mes = this.url.match(/^https?:\/\/[^/]*/);
              if (mes && mes.length >= 1) {
                key_uri = mes[0] + key_uri;
              }
              else {
                key_uri = partent_uri + key_uri;
              }
            }
            else if (/^file:\/\/\//.test(this.url) && !this.url_prefix && !/^http.*/.test(key_uri)) {
              let fileDir = this.url.replace('file:///', '').replace(/[^\\/]{1,}$/, '');
              let key_uri_ = path.join(fileDir, key_uri);
              if (!fs.existsSync(key_uri_)) {
                var me = key_uri.match(/([^\\\/\?]{1,})(\?|$)/i);
                if (me && me.length > 1) {
                  key_uri_ = path.join(fileDir, me[1]);
                }
                if (!fs.existsSync(key_uri_)) {
                  this.fail && this.fail('下载失败，请检查链接有效性');
                  return;
                }
              }
              key_uri = "file:///" + key_uri_;
            }
            else if (/^file:\/\/\//.test(this.url) && this.url_prefix && !/^http.*/.test(key_uri)) {
              key_uri = this.url_prefix + (this.url_prefix.endsWith('/') || key_uri.startWith('/') ? '' : "/") + key_uri;
            }

            if (/^http/.test(key_uri)) {
              await downloadFile(key_uri, that.dir, { filename: "aes.key", headers: that.headers, timeout: httpTimeout, agent: proxy_agent }).catch((err) => {
                logger.error(err);
                that.lastError = err;
              });
              if (!fs.existsSync(aes_path) && taskState.isTransientNetworkError(that.lastError)) {
                if (!that.taskActive()) return;
                transientHits++;
                if (transientHits >= 2) break;
                continue;
              }
            }
            else if (/^file:\/\/\//.test(key_uri)) {
              key_uri = key_uri.replace('file:///', '')
              if (fs.existsSync(key_uri)) {
                fs.copyFileSync(key_uri, aes_path);
              }
              else {
                this.fail && this.fail('下载失败，请检查链接有效性');
                return;
              }
            }
          }
          if (this.myKeyIV || fs.existsSync(aes_path)) {
            try {
              let key_ = null;
              let iv_ = null;
              if (!this.myKeyIV) {
                key_ = fs.readFileSync(aes_path);
                if (key_.length == 32) {
                  key_ = Buffer.from(fs.readFileSync(aes_path, { encoding: 'utf8' }), 'hex');
                }
                iv_ = segment.key.iv != null ? Buffer.from(segment.key.iv.buffer)
                  : Buffer.from(taskState.segmentIvIndex(that).toString(16).padStart(32, '0'), 'hex');
              }
              else {

                key_ = Buffer.from(this.myKeyIV.substr(0, 32), 'hex');
                if (this.myKeyIV.length >= 64) {
                  iv_ = Buffer.from(this.myKeyIV.substr(this.myKeyIV.length - 32, 32), 'hex');
                }
                else {
                  iv_ = Buffer.from(taskState.segmentIvIndex(that).toString(16).padStart(32, '0'), 'hex')
                }
              }
              logger.debug(`key:${key_.toString('hex')} | iv:${iv_.toString('hex')}`)
              let cipher = crypto.createDecipheriv((segment.key.method + "-cbc").toLowerCase(), key_, iv_);
              cipher.on('error', console.error);
              let inputData = fs.readFileSync(filpath_dl);
              let outputData = Buffer.concat([cipher.update(inputData), cipher.final()]);
              fs.writeFileSync(filpath, outputData);

              if (fs.existsSync(filpath_dl))
                fs.unlinkSync(filpath_dl);

              if (that.taskActive()) that.then && that.then();
              return;
            } catch (error) {
              logger.error(error)
              that.lastError = error;
              if (fs.existsSync(filpath_dl))
                fs.unlinkSync(filpath_dl);
              continue;
            }
          }
        }
        else {
          fs.renameSync(filpath_dl, filpath);
          break;
        }
      }
      if (!this.taskActive()) return;
      await this.settleSegment(filpath);
    }
    catch (e) {
      logger.error(e);
      this.lastError = this.lastError || e;
      if (!this.taskActive() || !filpath) return;
      try {
        await this.settleSegment(filpath);
      } catch (error) {
        logger.error(error);
      }
    }
    finally {
      _callback();
    }
  }
}

function queue_callback(that, callback) {
  that.callback(callback);
}

async function startDownload(object, iidx) {
  if (taskState.shouldExpandSplit(object)) {
    try {
      const loaded = await loadPlaylistForSplit(object);
      if (loaded) {
        const built = taskState.buildSplitJobs(Object.assign({}, object, { url: loaded.url }), loaded.segments, allocateSplitBase);
        if (built.plan.applied && built.jobs.length > 1) {
          logger.info(`split ${object.taskName || ''} into ${built.jobs.length} parts`);
          for (let partIndex = built.jobs.length - 1; partIndex >= 0; partIndex--) {
            startDownload(built.jobs[partIndex], partIndex);
          }
          return;
        }
      }
    } catch (error) {
      logger.error(error);
    }
  }
  let id = object && object.id != null ? object.id : (iidx != null ? (new Date().getTime() + iidx) : new Date().getTime());
  const run = registry.begin(id);
  let video = null;
  const failDownload = (status) => {
    if (!video || !run.isActive()) return;
    video.success = false;
    video.state = 'failed';
    video.status = status || '下载失败，请检查链接有效性';
    registry.deactivate(id);
    notifyTask('task-notify-end', video);
    persistVideos();
  };
  try {
    await run.prev;
    if (!run.isActive()) return;

    let headers = object.headers;
    let url_prefix = object.url_prefix;
    let taskName = object.taskName;
    let myKeyIV = object.myKeyIV;
    let url_src = object.url;
    let taskIsDelTs = object.taskIsDelTs;
    if (!taskName) {
      taskName = `${id}`;
    }
    let dir = path.join(app.getAppPath().replace(/resources\\app.asar$/g, ""), 'download/' + taskName.replace(/["“”，\.。\|\/\\ \*:;\?<>]/g, ""));
    if (globalConfigSaveVideoDir) {
      dir = path.join(globalConfigSaveVideoDir, taskName.replace(/["“”，\.。\|\/\\ \*:;\?<>]/g, ""))
    }

    video = findVideo(id);
    const created = !video;
    if (!video) {
      video = {
        id: id,
        url: url_src,
        url_prefix: url_prefix,
        dir: dir,
        segment_total: 0,
        segment_downloaded: 0,
        time: dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss"),
        status: '初始化...',
        state: 'downloading',
        isLiving: false,
        headers: headers,
        taskName: taskName,
        myKeyIV: myKeyIV,
        taskIsDelTs: taskIsDelTs,
        success: true,
        videopath: ''
      };
      if (object.splitPart) video.splitPart = Object.assign({}, object.splitPart);
      configVideos.unshift(video);
    } else {
      dir = video.dir || dir;
      video.dir = dir;
      video.state = 'downloading';
      video.success = true;
      video.isLiving = false;
      video.status = '初始化...';
      if (!video.taskName) video.taskName = taskName;
      if (headers) video.headers = headers;
      if (url_prefix) video.url_prefix = url_prefix;
      if (myKeyIV) video.myKeyIV = myKeyIV;
      if (typeof taskIsDelTs === 'boolean') video.taskIsDelTs = taskIsDelTs;
      if (!video.splitPart && object.splitPart) video.splitPart = Object.assign({}, object.splitPart);
      taskName = video.taskName || taskName;
      headers = video.headers || headers;
      url_prefix = video.url_prefix || url_prefix;
      myKeyIV = video.myKeyIV || myKeyIV;
      if (video.url) url_src = video.url;
    }

    logger.info(dir);
    logger.info(`task-run-begin ${id} gen=${run.gen}`);
    GA4.sendEvent('download', { time: dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss") });
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    persistVideos();
    notifyTask(created ? 'task-notify-create' : 'task-notify-update', video);
    if (!run.isActive()) return;

    const reconnect = taskState.createReconnectGate();
    const waitReconnect = () => reconnect.wait(
      () => run.isActive() && video && video.success !== false,
      () => {
        if (!run.isActive() || !video || video.success === false) return;
        taskState.markReconnect(video, (item) => notifyTask('task-notify-update', item));
      }
    );

    let parser = new Parser();
    if (/^file:\/\/\//g.test(url_src)) {
      parser.push(fs.readFileSync(url_src.replace(/^file:\/\/\//, '')));
      parser.end();
    }
    else {
      while (run.isActive()) {
        parser = new Parser();
        let playlistError = null;
        for (let index = 0; index < 3 && run.isActive(); index++) {
          let response = null;
          try {
            response = await got(url_src, {
              headers: headers, timeout: httpTimeout, retry: 0, agent: proxy_agent, https: {
                rejectUnauthorized: false
              }
            });
          } catch (error) {
            playlistError = error;
            logger.error(error);
          }
          if (!run.isActive()) return;
          if (response && response.body != null && response.body != '') {
            playlistError = null;
            parser.push(response.body);
            parser.end();
            if ((!parser.manifest.segments || !parser.manifest.segments.length)
              && parser.manifest.playlists && parser.manifest.playlists.length >= 1) {
              url_src = url.resolve(url_src, parser.manifest.playlists[0].uri);
              logger.info(`redirect ${parser.manifest.playlists[0].uri} to ${url_src} index:${index}`);
              index = 0;
              parser = new Parser();
              continue;
            }
            break;
          }
        }
        if (!run.isActive()) return;
        if (parser.manifest && parser.manifest.segments && parser.manifest.segments.length) {
          reconnect.noteSuccess();
          break;
        }
        if (!taskState.isTransientNetworkError(playlistError)) break;
        const proceed = await waitReconnect();
        if (!proceed || !run.isActive()) return;
      }
    }
    if (!run.isActive()) return;

    let segments = (parser.manifest && parser.manifest.segments) || [];
    let rangeStart = 0;
    const splitPart = video.splitPart || null;
    if (splitPart) {
      const bounds = taskState.partBounds(segments.length, splitPart);
      rangeStart = bounds.start;
      segments = segments.slice(bounds.start, bounds.end);
    }
    let count_seg = segments.length;
    if (!count_seg) {
      failDownload('下载失败，请检查链接有效性');
      return;
    }
    video.url = url_src;
    video.segment_total = count_seg;

    for (let iSeg = 0; iSeg < count_seg; iSeg++) {
      const existing = path.join(dir, taskState.segmentFileName(iSeg));
      if (fs.existsSync(existing) && fs.statSync(existing).size <= 0) {
        try { fs.unlinkSync(existing); } catch (error) { logger.error(error); }
      }
    }
    const plan = taskState.inspectSegments(dir, count_seg, fs);
    let count_downloaded = plan.downloaded;
    video.segment_downloaded = count_downloaded;
    video.status = count_downloaded > 0 ? `下载中...${count_downloaded}/${count_seg}` : '初始化...';
    video.state = 'downloading';
    notifyTask('task-notify-update', video);

    const queueFinished = async () => {
      if (!run.isActive() || !video.success) return;
      logger.info('download success');
      video.state = 'merging';
      video.status = "已完成，合并中...";
      notifyTask('task-notify-end', video);
      const orderedInputs = taskState.mergeInputFiles(dir, segments);
      const missingInit = orderedInputs.filter(file => taskState.isInitFile(file) && taskState.fileSize(file, fs) <= 0);
      if (missingInit.length) {
        failDownload('下载失败，初始化片段未完成');
        logger.error(`[${url_src}] initialization segment missing`);
        return;
      }
      let fileSegments = orderedInputs.filter(file => taskState.fileSize(file, fs) > 0);
      if (!fileSegments.some(file => !taskState.isInitFile(file))) {
        failDownload('下载失败，请检查链接有效性');
        logger.error(`[${url_src}] 下载失败，请检查链接有效性`);
        return;
      }
      const safeName = taskName.replace(/["“”，\.。\|\/\\ \*:;\?<>]/g, "");
      let outPathMP4 = path.join(dir, safeName + '.mp4');
      let outPathMP4_ = path.join(globalConfigSaveVideoDir, safeName + '.mp4');
      if (fs.existsSync(ffmpegPath)) {
        await new Promise((resolve) => {
          let settled = false;
          let timer = null;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          timer = setTimeout(() => {
            logger.error('merge timeout');
            if (video.state === 'merging') {
              video.success = false;
              video.state = 'failed';
              video.status = '合并出错，请尝试手动合并';
              notifyTask('task-notify-end', video);
              persistVideos();
            }
            done();
          }, 300000);
          let ffmpegInputStream = new FFmpegStreamReadable(null);
          new ffmpeg(ffmpegInputStream)
            .setFfmpegPath(ffmpegPath)
            .videoCodec('copy')
            .audioCodec('copy')
            .format('mp4')
            .save(outPathMP4)
            .on('error', (error) => {
              logger.error(error)
              video.videopath = "";
              video.success = false;
              video.state = 'failed';
              video.status = "合并出错，请尝试手动合并";
              notifyTask('task-notify-end', video);
              persistVideos();
              done();
            })
            .on('end', function () {
              try {
                if (video.state === 'failed' || video.state === 'stopped') return;
                logger.info(`${outPathMP4} merge finished.`)
                video.videopath = "";
                fs.existsSync(outPathMP4) && (fs.renameSync(outPathMP4, outPathMP4_), video.videopath = outPathMP4_);
                video.state = 'completed';
                video.status = "已完成"
                notifyTask('task-notify-end', video);
                if (video.taskIsDelTs) {
                  try {
                    let index_path = path.join(dir, 'index.txt');
                    fs.existsSync(index_path) && fs.unlinkSync(index_path);
                    fileSegments.forEach(item => fs.existsSync(item) && fs.unlinkSync(item));
                    fs.rmdirSync(dir);
                  } catch (error) {
                    logger.error(error);
                  }
                }
                persistVideos();
              } finally {
                done();
              }
            })
            .on('progress', (info) => {
              logger.info(JSON.stringify(info));
            });

          (async () => {
            try {
              for (let i = 0; i < fileSegments.length; i++) {
                if (!run.isActive()) break;
                let percent = Number.parseInt((i + 1) * 100 / fileSegments.length);
                video.state = 'merging';
                video.status = `合并中[${percent}%]`;
                notifyTask('task-notify-end', video);
                let filePath = fileSegments[i];
                fs.existsSync(filePath) && ffmpegInputStream.push(fs.readFileSync(filePath));
                while (ffmpegInputStream._readableState.length > 0) {
                  await sleep(100);
                }
                console.log("push " + percent);
              }
              console.log("push(null) end");
              ffmpegInputStream.push(null);
            } catch (error) {
              logger.error(error);
              done();
            }
          })();
        });
      }
      else {
        video.videopath = outPathMP4;
        video.state = 'completed';
        video.status = "已完成，未发现本地FFMPEG，不进行合成。"
        notifyTask('task-notify-end', video);
        persistVideos();
      }
    };

    const initHooks = {
      isActive: () => run.isActive(),
      wait: waitReconnect,
      headers: headers
    };
    try {
      const groups = taskState.initGroups(segments);
      const initMissing = groups.some(group => taskState.fileSize(path.join(dir, taskState.initFileName(group.start)), fs) <= 0);
      if (initMissing) {
        video.status = '下载初始化片段...';
        video.state = 'downloading';
        notifyTask('task-notify-update', video);
      }
      const savedInit = await initSegment.ensureInitializationSegments({
        dir: dir,
        playlistUrl: url_src,
        urlPrefix: url_prefix,
        segments: segments,
        fs: fs,
        isActive: () => run.isActive(),
        fetchBytes: (uri, byterange) => fetchInitBytes(uri, byterange, initHooks),
        decrypt: (bytes, group) => decryptInitialization(bytes, group, rangeStart + group.start, {
          dir: dir,
          playlistUrl: url_src,
          urlPrefix: url_prefix,
          headers: headers,
          myKeyIV: myKeyIV,
          hooks: initHooks
        })
      });
      if (savedInit.downloaded) logger.info(`saved initialization segments ${savedInit.downloaded} -> ${dir}`);
      reconnect.noteSuccess();
    } catch (error) {
      logger.error(error);
      if (!error || error.code !== 'ESTOP') failDownload('下载失败，初始化片段未完成');
      return;
    }
    if (!run.isActive()) return;

    if (!plan.pending.length) {
      await queueFinished();
      return;
    }

    await new Promise((resolve) => {
      var tsQueues = async.queue(queue_callback, 10);
      tsQueues.pause();
      tsQueues.drain(() => {
        queueFinished().catch((error) => {
          logger.error(error);
          failDownload('下载失败，请检查链接有效性');
        }).then(resolve, resolve);
      });
      plan.pending.forEach((iSeg) => {
        let qo = new QueueObject();
        qo.dir = dir;
        qo.idx = iSeg;
        qo.id = id;
        qo.url = url_src;
        qo.url_prefix = url_prefix;
        qo.headers = headers;
        qo.myKeyIV = myKeyIV;
        qo.segment = segments[iSeg];
        if (splitPart) qo.sequence = rangeStart + iSeg;
        qo.isActive = () => run.isActive();
        qo.fail = failDownload;
        qo.waitReconnect = waitReconnect;
        qo.requeue = function (item) {
          if (!run.isActive() || video.success === false) return;
          tsQueues.push(item);
        };
        qo.then = function () {
          if (!run.isActive() || video.success === false) return;
          reconnect.noteSuccess();
          count_downloaded = count_downloaded + 1
          video.segment_downloaded = count_downloaded;
          video.state = 'downloading';
          video.status = `下载中...${count_downloaded}/${count_seg}`
          notifyTask('task-notify-update', video);
        };
        tsQueues.push(qo);
      });
      tsQueues.resume();
    });
  } catch (error) {
    logger.error(error);
    failDownload('下载失败，请检查链接有效性');
  } finally {
    run.finish();
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class FFmpegStreamReadable extends Readable {
  constructor(opt) {
    super(opt);
  }
  _read() { }
}

async function startDownloadLive(object) {
  let id = object && object.id ? object.id : new Date().getTime();
  const run = registry.begin(id);
  let video = null;
  let ffmpegInputStream = null;
  let notifyLiveClosed = () => { };
  const closeLiveFfmpeg = () => {
    if (!ffmpegInputStream) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 120000);
      notifyLiveClosed = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        ffmpegInputStream.push(null);
      } catch (error) {
        logger.info(error);
        clearTimeout(timer);
        resolve();
      }
    });
  };
  try {
    await run.prev;
    if (!run.isActive()) return;

    let headers = object.headers;
    let taskName = object.taskName;
    let myKeyIV = object.myKeyIV;
    let mediaUrl = object.url;
    if (!taskName) {
      taskName = `${id}`;
    }
    let dir = path.join(app.getAppPath().replace(/resources\\app.asar$/g, ""), 'download/' + taskName.replace(/["“”，\.。\|\/\\ \*:;\?<>]/g, ""));
    if (globalConfigSaveVideoDir) {
      dir = path.join(globalConfigSaveVideoDir, taskName.replace(/["“”，\.。\|\/\\ \*:;\?<>]/g, ""))
    }

    video = findVideo(id);
    const created = !video;
    if (!video) {
      video = {
        id: id,
        url: mediaUrl,
        dir: dir,
        segment_total: 100,
        segment_downloaded: 0,
        time: dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss"),
        status: '初始化...',
        state: 'downloading',
        isLiving: true,
        myKeyIV: myKeyIV,
        taskName: taskName,
        headers: headers,
        success: true,
        videopath: ''
      };
      configVideos.unshift(video);
    } else {
      dir = video.dir || dir;
      video.dir = dir;
      video.url = video.url || mediaUrl;
      video.state = 'downloading';
      video.success = true;
      video.isLiving = true;
      video.status = '初始化...';
      if (!video.taskName) video.taskName = taskName;
      if (headers) video.headers = headers;
      if (myKeyIV) video.myKeyIV = myKeyIV;
      taskName = video.taskName || taskName;
      headers = video.headers || headers;
      mediaUrl = video.url || mediaUrl;
    }
    if (!video.segment_total) video.segment_total = 100;

    logger.info(dir);
    logger.info(`task-run-begin ${id} gen=${run.gen}`);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    persistVideos();
    notifyTask(created ? 'task-notify-create' : 'task-notify-update', video);
    if (!run.isActive()) return;

    let count_downloaded = video.segment_downloaded || 0;
    let partent_uri = mediaUrl.replace(/([^\/]*\?.*$)|([^\/]*$)/g, '');
    let segmentSet = new Set();
    let pushedInitIdentity = '';
    let ffmpegObj = null;
    const liveReconnect = taskState.createReconnectGate();
    const waitLive = () => liveReconnect.wait(
      () => run.isActive(),
      () => {
        if (!run.isActive() || !video) return;
        taskState.markReconnect(video, (item) => notifyTask('task-notify-update', item));
      }
    );

    while (run.isActive()) {
      try {
        let response = null;
        let playlistError = null;
        try {
          response = await got(mediaUrl, {
            headers: headers, timeout: httpTimeout, retry: 0, agent: proxy_agent, https: {
              rejectUnauthorized: false
            }
          });
        } catch (error) {
          playlistError = error;
          logger.error(error);
        }
        if (!run.isActive()) break;
        if (response == null || response.body == null || response.body == '') {
          if (taskState.isTransientNetworkError(playlistError)) {
            const proceed = await waitLive();
            if (proceed && run.isActive()) continue;
          }
          break;
        }
        liveReconnect.noteSuccess();
        let parser = new Parser();
        parser.push(response.body);
        parser.end();

        let count_seg = parser.manifest.segments.length;
        let segments = parser.manifest.segments;
        logger.info(`解析到 ${count_seg} 片段`)
        if (count_seg > 0) {
          //开始下载片段的时间，下载完毕后，需要计算下次请求的时间
          let _startTime = new Date();
          let _videoDuration = 0;
          for (let iSeg = 0; iSeg < segments.length; iSeg++) {
            let segment = segments[iSeg];
            if (segmentSet.has(segment.uri)) {
              continue;
            }
            if (!run.isActive()) {
              break;
            }
            _videoDuration = _videoDuration + segment.duration * 1000;
            let uri_ts = '';
            if (/^http.*/.test(segment.uri)) {
              uri_ts = segment.uri;
            }
            else if (/^\/.*/.test(segment.uri)) {
              let mes = mediaUrl.match(/^https?:\/\/[^/]*/);
              if (mes && mes.length >= 1) {
                uri_ts = mes[0] + segment.uri;
              }
              else {
                uri_ts = partent_uri + segment.uri;
              }
            }
            else {
              uri_ts = partent_uri + segment.uri;
            }

            let filename = `${((count_downloaded + 1) + '').padStart(6, '0')}.ts`;
            let filpath = path.join(dir, filename);
            let filpath_dl = path.join(dir, filename + ".dl");

            for (let index = 0; index < 3; index++) {
              if (!run.isActive()) {
                break;
              }

              let segmentError = null;
              await downloadFile(uri_ts, dir, { filename: filename + ".dl", timeout: httpTimeout, headers: headers, agent: proxy_agent }).catch((err) => {
                segmentError = err;
                logger.error(err)
                if (fs.existsSync(filpath_dl)) {
                  fs.unlinkSync(filpath_dl);
                }
              });
              if (!run.isActive()) break;
              if (fs.existsSync(filpath_dl)) {
                let stat = fs.statSync(filpath_dl);
                if (stat.size > 0) {
                  fs.renameSync(filpath_dl, filpath);
                }
                else {
                  fs.unlinkSync(filpath_dl);
                }
              }
              if (fs.existsSync(filpath)) {
                let initBytes = null;
                const initIdentity = taskState.mapIdentity(segment && segment.map);
                if (initIdentity && initIdentity !== pushedInitIdentity && fs.existsSync(ffmpegPath)) {
                  try {
                    initBytes = await readInitializationBytes(segment.map, mediaUrl, '', {
                      isActive: () => run.isActive(),
                      wait: waitLive,
                      headers: headers
                    });
                  } catch (error) {
                    logger.error(error);
                    if (error && error.code === 'ESTOP') break;
                    continue;
                  }
                }
                segmentSet.add(segment.uri);
                if (ffmpegObj == null) {
                  let outPathMP4 = path.join(dir, id + '.mp4');
                  let newid = id;
                  //不要覆盖之前下载的直播内容
                  while (fs.existsSync(outPathMP4)) {
                    outPathMP4 = path.join(dir, newid + '.mp4');
                    newid = newid + 1;
                  }
                  if (fs.existsSync(ffmpegPath)) {
                    ffmpegInputStream = new FFmpegStreamReadable(null);

                    ffmpegObj = new ffmpeg(ffmpegInputStream)
                      .setFfmpegPath(ffmpegPath)
                      .videoCodec('copy')
                      .audioCodec('copy')
                      .save(outPathMP4)
                      .on('error', function (err) {
                        logger.info(err);
                        notifyLiveClosed();
                      })
                      .on('end', function () {
                        try {
                          if (run.isActive()) {
                            video.videopath = outPathMP4;
                            video.state = 'completed';
                            video.status = "已完成";
                            notifyTask('task-notify-end', video);
                            persistVideos();
                          } else if (!video.videopath && fs.existsSync(outPathMP4)) {
                            video.videopath = outPathMP4;
                            persistVideos();
                          }
                        } finally {
                          notifyLiveClosed();
                        }
                      })
                      .on('progress', logger.info);
                  }
                  else {
                    video.videopath = outPathMP4;
                    video.status = "已完成，未发现本地FFMPEG，不进行合成。"
                    notifyTask('task-notify-update', video);
                  }
                }

                if (ffmpegInputStream) {
                  if (initBytes && initBytes.length) {
                    ffmpegInputStream.push(initBytes);
                    pushedInitIdentity = initIdentity;
                  }
                  ffmpegInputStream.push(fs.readFileSync(filpath));
                  fs.unlinkSync(filpath);
                }

                count_downloaded = count_downloaded + 1;
                video.segment_downloaded = count_downloaded;
                video.segment_total = Math.max(video.segment_total || 0, count_downloaded);
                if (run.isActive()) {
                  liveReconnect.noteSuccess();
                  video.state = 'downloading';
                  video.status = `直播中... [${count_downloaded}]`;
                  notifyTask('task-notify-update', video);
                }
                break;
              }
              if (taskState.isTransientNetworkError(segmentError)) {
                const proceed = await waitLive();
                if (!proceed || !run.isActive()) break;
                index = -1;
              }
            }
          }
          if (run.isActive()) {
            //使下次下载M3U8时间提前1秒钟。
            _videoDuration = _videoDuration - 1000;
            let _downloadTime = (new Date().getTime() - _startTime.getTime());
            if (_downloadTime < _videoDuration) {
              await sleep(_videoDuration - _downloadTime);
            }
          }
        }
        else {
          break;
        }
        parser = null;
      }
      catch (error) {
        logger.info(error && error.response ? error.response.body : error);
        if (!run.isActive()) break;
      }
    }

    await closeLiveFfmpeg();
    if (!run.isActive()) return;
    if (count_downloaded <= 0) {
      video.videopath = '';
      video.success = false;
      video.state = 'failed';
      video.status = "已完成，下载失败";
      notifyTask('task-notify-end', video);
      persistVideos();
      return;
    }
    if (video.state !== 'completed') {
      video.state = 'completed';
      if (!video.status || video.status.indexOf('直播中') === 0 || video.status === '初始化...') {
        video.status = '已完成';
      }
      notifyTask('task-notify-end', video);
      persistVideos();
    }
  } catch (error) {
    logger.error(error);
    if (video && run.isActive()) {
      video.success = false;
      video.state = 'failed';
      video.status = '下载失败，请检查链接有效性';
      notifyTask('task-notify-end', video);
      persistVideos();
    }
  } finally {
    run.finish();
  }
}

function formatTime(duration) {
  let sec = Math.floor(duration % 60).toLocaleString();
  let min = Math.floor(duration / 60 % 60).toLocaleString();
  let hour = Math.floor(duration / 3600 % 60).toLocaleString();
  if (sec.length != 2) sec = '0' + sec;
  if (min.length != 2) min = '0' + min;
  if (hour.length != 2) hour = '0' + hour;
  return hour + ":" + min + ":" + sec;
}


ipcMain.on('delvideo', function (event, id) {
  configVideos.forEach(Element => {
    if (Element.id == id) {
      try {
        registry.stop(Element.id);
        if (false && fs.existsSync(Element.dir)) {
          var files = fs.readdirSync(Element.dir)
          files.forEach(e => {
            //fs.unlinkSync(path.join(Element.dir,e));
            shell.moveItemToTrash(path.join(Element.dir, e))
          })
          //fs.rmdirSync(Element.dir,{recursive :true})
          shell.moveItemToTrash(Element.dir)
        }
        var nIdx = configVideos.indexOf(Element);
        if (nIdx > -1) {
          configVideos.splice(nIdx, 1);
          persistVideos();
        }
        event.sender.send("delvideo-reply", Element);
      } catch (error) {
        logger.error(error)
      }
    }
  });
});

function showDirInExploer(arg) {
  openFolder.openFolder(arg, { fs, shell, logger, videos: configVideos }).catch((error) => {
    logger.error(error);
  });
}

ipcMain.on('opendir', function (event, arg) {
  showDirInExploer(arg);
});

ipcMain.on('playvideo', function (event, arg) {
  createPlayerWindow(arg);
});
ipcMain.on('StartOrStop', function (event, arg) {
  logger.info(arg);

  let id = Number.parseInt(arg, 10);
  if (!Number.isFinite(id)) {
    logger.info("不存在此任务");
    return;
  }
  let video = findVideo(id);
  if (!video) {
    logger.info("不存在此任务");
    return;
  }
  if (video.state === 'completed' || video.state === 'merging') {
    notifyTask('task-notify-update', video);
    return;
  }
  if (registry.isRunning(id) || video.state === 'downloading') {
    registry.stop(id);
    video.state = 'stopped';
    video.status = taskState.stoppedStatus(video);
    persistVideos();
    notifyTask('task-notify-update', video);
    logger.info(`task-run-stop ${id}`);
    return;
  }
  video.state = 'downloading';
  video.success = true;
  video.status = '初始化...';
  notifyTask('task-notify-update', video);
  if (video.isLiving == true) {
    startDownloadLive(video);
  }
  else {
    startDownload(video);
  }
});

ipcMain.on('setting_isdelts', function (event, arg) {
  isdelts = arg;
});

ipcMain.on('get-config-dir', function (event, arg) {
  event.sender.send("get-config-dir-reply", {
    config_save_dir: globalConfigSaveVideoDir,
    config_ffmpeg: ffmpegPath,
    config_proxy: nconf.get('config_proxy'),
    task_name_width: nconf.get('task_name_width')
  });
})
ipcMain.on('set-config', function (event, data) {
  nconf.set(data.key, data.value);
  nconf.save();

  if (data.key == 'config_proxy') {
    const config_proxy = nconf.get('config_proxy');
    proxy_agent = config_proxy ? {
      http: new HttpProxyAgent({
        keepAlive: true,
        keepAliveMsecs: 1000,
        maxSockets: 256,
        maxFreeSockets: 256,
        scheduling: 'lifo',
        proxy: config_proxy
      }),
      https: new HttpsProxyAgent({
        keepAlive: true,
        keepAliveMsecs: 1000,
        maxSockets: 256,
        maxFreeSockets: 256,
        scheduling: 'lifo',
        proxy: config_proxy
      })
    } : null;
  }
})

ipcMain.on('open-config-dir', function (event, arg) {
  let SaveDir = globalConfigSaveVideoDir;
  logger.debug(`初始目录 ${SaveDir}`);
  dialog.showOpenDialog(mainWindow, {
    title: "请选择文件夹",
    defaultPath: SaveDir ? SaveDir : '',
    properties: ['openDirectory', 'createDirectory'],
  }).then(result => {
    if (!result.canceled && result.filePaths.length == 1) {
      logger.debug(`选择目录 ${result.filePaths}`);
      globalConfigSaveVideoDir = result.filePaths[0];
      nconf.set('SaveVideoDir', globalConfigSaveVideoDir);
      nconf.save();
      event.sender.send("get-config-dir-reply", { config_save_dir: globalConfigSaveVideoDir, config_ffmpeg: ffmpegPath });
    }
  }).catch(err => {
    logger.error(`showOpenDialog ${err}`)
  });
});

ipcMain.on('open-select-m3u8', function (event, arg) {
  dialog.showOpenDialog(mainWindow, {
    title: "请选择一个M3U8文件",
    properties: ['openFile'],
  }).then(result => {
    if (!result.canceled && result.filePaths.length == 1) {
      event.sender.send("open-select-m3u8-reply", `file:///${result.filePaths[0]}`);
    }
  }).catch(err => {
    logger.error(`showOpenDialog ${err}`)
  });
});

function listFragmentDirectory(target) {
  if (!target) return [];
  try {
    if (!fs.statSync(target).isDirectory()) return [];
  } catch (error) {
    return [];
  }
  let names = [];
  try {
    names = fs.readdirSync(target);
  } catch (error) {
    return [];
  }
  const files = names.filter(name => /\.ts$/i.test(name)).map(name => path.join(target, name));
  return taskState.orderFragmentFiles(files, fs);
}

function preferFragmentFiles(paths) {
  const list = Array.isArray(paths) ? paths : [];
  const ts = list.filter(file => /\.ts$/i.test(String(file || '')));
  return taskState.orderFragmentFiles(ts.length ? ts : list, fs);
}

ipcMain.on('open-select-ts-dir', function (event, arg) {
  if (arg) {
    const listed = listFragmentDirectory(arg);
    if (listed.length) {
      event.sender.send('open-select-ts-dir-reply', arg);
      event.sender.send('open-select-ts-select-reply', listed);
    }
    return;
  }
  dialog.showOpenDialog(mainWindow, {
    title: "请选择欲合并的TS文件",
    properties: ['openFile', 'openDirectory', 'multiSelections'],
    filters: [{ name: '视频片段', extensions: ['ts'] }, { name: '所有文件', extensions: ['*'] }]
  }).then(result => {
    if (result.canceled || !result.filePaths || !result.filePaths.length) return;
    if (result.filePaths.length === 1) {
      const listed = listFragmentDirectory(result.filePaths[0]);
      if (listed.length) {
        event.sender.send('open-select-ts-dir-reply', result.filePaths[0]);
        event.sender.send('open-select-ts-select-reply', listed);
        return;
      }
    }
    event.sender.send('open-select-ts-dir-reply', result.filePaths[0]);
    event.sender.send('open-select-ts-select-reply', preferFragmentFiles(result.filePaths));
  }).catch(err => {
    logger.error(`showOpenDialog ${err}`)
  });
});

ipcMain.on('start-merge-ts', async function (event, task) {
  if (!task) return;
  GA4.sendEvent('video_merge', { time: dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss") });
  let name = task.name ? task.name : (new Date().getTime() + '');

  let dir = path.join(globalConfigSaveVideoDir, name);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  let outPathMP4 = path.join(dir, `${new Date().getTime()}.mp4`);

  const mergeFiles = preferFragmentFiles(task.ts_files);
  if (!mergeFiles.length) {
    mainWindow.webContents.send('start-merge-ts-status', { code: -2, progress: 100, status: '合并出错|没有可合并的片段' });
    return;
  }

  if (fs.existsSync(ffmpegPath)) {
    mainWindow.webContents.send('start-merge-ts-status', { code: 0, progress: 1, status: '开始合并...' });
    const mergeStream = new FFmpegStreamReadable(null);

    let ffmpegObj = new ffmpeg(mergeStream)
      .setFfmpegPath(ffmpegPath)
      .videoCodec(task.mergeType == 'speed' ? 'copy' : 'libx264')
      .audioCodec(task.mergeType == 'speed' ? 'copy' : 'aac')
      .format('mp4')
      .save(outPathMP4)
      .on('error', (error) => {
        logger.error(error)
        mainWindow.webContents.send('start-merge-ts-status', { code: -2, progress: 100, status: '合并出错|' + error });
      })
      .on('end', function () {
        logger.info(`${outPathMP4} merge finished.`)
        mainWindow.webContents.send('start-merge-ts-status', { code: 1, progress: 100, status: 'success', dir: dir, path: outPathMP4 });
      })
      .on('progress', (info) => {
        logger.info(JSON.stringify(info));
        mainWindow.webContents.send('start-merge-ts-status', { code: 0, progress: -1, status: JSON.stringify(info) });
      });
    let count = mergeFiles.length
    for (let index = 0; index < count; index++) {
      const file = mergeFiles[index];
      mergeStream.push(fs.readFileSync(file));
      while (mergeStream._readableState.length > 0) {
        await sleep(200);
      }
      let precent = Number.parseInt((index + 1) * 100 / count);
      mainWindow.webContents.send('start-merge-ts-status', { code: 0, progress: precent, status: `合并中...[${precent}%]` });
    }
    mergeStream.push(null);
  }
  else {
    mainWindow.webContents.send('start-merge-ts-status', { code: -1, progress: 100, status: '未检测到FFMPEG,不进行合并操作。' });
  }
});


ipcMain.on("new-hook-url-window", function () {

});