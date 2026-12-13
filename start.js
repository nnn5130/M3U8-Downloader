const { ipcRenderer, shell, webUtils } = require('electron');
const taskState = require('./lib/task-state');
const nameWidth = require('./lib/name-width');

function storedNameWidth() {
  try {
    return localStorage.getItem(nameWidth.STORAGE_KEY);
  } catch (error) {
    return null;
  }
}

// Electron 32 移除了 File.path，拖放文件要走 webUtils。
function nativeFilePath(file) {
  return webUtils.getPathForFile(file);
}

const _app = new Vue({
  el: '#app',
  data: function () {
    return {
      version: '',
      m3u8_url: '',
      m3u8_urls: '',
      ts_dir: '',
      ts_urls: [],
      m3u8_url_prefix: '',
      dlg_header_visible: false,
      dlg_newtask_visible: false,
      config_save_dir: '',
      config_ffmpeg: '',
      config_proxy: '',
      headers: '',
      myKeyIV: '',
      myLocalKeyIV: '',
      taskName: '',
      taskIsDelTs: true,
      splitEnabled: false,
      splitMode: 'count',
      splitCount: 100,
      splitMinutes: 60,
      allVideos: [],
      taskNameWidth: nameWidth.readStoredNameWidth(storedNameWidth()),
      nameWidthLimit: 4000,
      tabPane: '',
      tsMergeType: 'speed',
      tsMergeProgress: 0,
      tsMergeStatus: '',
      tsMergeMp4Path: '',
      tsMergeMp4Dir: '',
      tsTaskName: '',
      downSpeed: '0 MB/s',
      playlists: [],
      playlistUri: '',
      addTaskMessage: ''
    }
  },
  methods: {
    installEvent: function (e) {
      let that = this;
      ipcRenderer.on('get-version-reply', function (event, data) {
        that.version = data;
      });

      ipcRenderer.on('notify-download-speed', function (event, data) {
        that.downSpeed = data;
      });

      ipcRenderer.on('get-all-videos-reply', function (event, data) {
        that.allVideos = data;
        that.$nextTick(function () { that.updateNameWidthLimit(); });
      });

      ipcRenderer.on('get-config-dir-reply', function (event, data) {
        that.config_save_dir = data.config_save_dir;
        that.config_ffmpeg = data.config_ffmpeg;
        data.config_proxy && (that.config_proxy = data.config_proxy);
        that.applyStoredNameWidth(data.task_name_width);
      });
      ipcRenderer.on('open-select-m3u8-reply', function (event, data) {
        that.m3u8_url = data;
      });
      ipcRenderer.on('open-select-ts-dir-reply', function (event, data) {
        that.ts_dir = data;
      });
      ipcRenderer.on('open-select-ts-select-reply', function (event, data) {
        that.ts_urls = data;
        that.ts_dir = `选择了 [${that.ts_urls.length}] 个视频`;
      });

      ipcRenderer.on('task-add-reply', function (event, data) {
        if (data.code != 1) {
          that.dlg_newtask_visible = false;
          that.taskName = '';
          that.m3u8_url = '';
          that.m3u8UrlChange();
          that.notifyTaskStatus(data.code, data.message);
          return;
        }
        that.playlists = data.playlists;
        that.playlistUri = that.playlists[0].uri;
        that.addTaskMessage = "请选择一种画质";
      });
      ipcRenderer.on('task-notify-create', function (event, data) {
        that.allVideos.splice(0, 0, data);
      });
      ipcRenderer.on('task-notify-update', function (event, data) {
        for (let idx = 0; idx < that.allVideos.length; idx++) {
          let e = that.allVideos[idx];
          if (e.id == data.id) {
            Vue.set(that.allVideos, idx, data);
            return;
          }
        }
      });

      ipcRenderer.on('task-notify-end', function (event, data) {
        for (let idx = 0; idx < that.allVideos.length; idx++) {
          let e = that.allVideos[idx];
          if (e.id == data.id) {
            Vue.set(that.allVideos, idx, data);
            return;
          }
        }
      });
      ipcRenderer.on('start-merge-ts-status', function (event, msg) {

        if (msg.progress != -1) that.tsMergeProgress = msg.progress;
        if (msg.status) that.tsMergeStatus = msg.status;
        if (msg.code == 1) {
          that.tsMergeMp4Dir = msg.dir;
          that.tsMergeMp4Path = msg.path;
        }
      });

      ipcRenderer.on('delvideo-reply', function (event, data) {
        for (let idx = 0; idx < that.allVideos.length; idx++) {
          let e = that.allVideos[idx];
          if (e.id == data.id) {
            that.allVideos.splice(idx, 1);
            return;
          }
        }
      });

      ipcRenderer.send('get-version');
      ipcRenderer.send('get-all-videos');
      ipcRenderer.send('get-config-dir');
    },
    clickAClick: function (e) {
      e.preventDefault();
      console.log(e.target.href);
      shell.openExternal(e.target.href);
    },
    clickStartHookUrl: function (e) {
      ipcRenderer.send('new-hook-url-window');
    },
    clickClose: function (e) {
      ipcRenderer.send('hide-windows');
    },
    clickNewTask: function (e) {
      if (!this.config_save_dir) {
        this.tabPane = "setting";
        this.$message({ title: '提示', type: 'error', message: "请先设置存储路径，再开始下载视频", offset: 100, duration: 1000 });
        return;
      }
      this.dlg_newtask_visible = true;
      this.taskName = '';
      this.m3u8_url = '';
      this.m3u8UrlChange();
    },
    splitPayload: function () {
      return {
        enabled: this.splitEnabled === true,
        mode: this.splitMode === 'duration' ? 'duration' : 'count',
        count: this.splitCount,
        minutes: this.splitMinutes
      };
    },
    splitInputReady: function () {
      if (!this.splitEnabled) return true;
      if (this.splitMode === 'duration') return Number(this.splitMinutes) > 0;
      return Math.floor(Number(this.splitCount)) > 0;
    },
    clickNewTaskOK: function (e) {
      if (this.m3u8_url != '') {
        if (!this.splitInputReady()) {
          this.$message({ title: '提示', type: 'error', message: "请填写大于 0 的拆分数量或时长", offset: 100, duration: 1500 });
          return;
        }
        let m3u8_url = this.m3u8_url;
        if (this.playlistUri != '') {
          const uri = this.playlistUri;
          m3u8_url = uri[0] == '/' ? (m3u8_url.substr(0, m3u8_url.indexOf('/', 10)) + uri) : uri;
        }

        ipcRenderer.send('task-add', {
          url: m3u8_url,
          headers: this.headers,
          myKeyIV: this.myKeyIV,
          taskName: this.taskName,
          taskIsDelTs: this.taskIsDelTs,
          url_prefix: this.m3u8_url_prefix,
          split: this.splitPayload()
        });

        this.addTaskMessage = "正在检查链接..."
      }
      else {
        this.$message({ title: '提示', type: 'error', message: "请输入正确的M3U8-URL或者导入(.m3u8)文件", offset: 100, duration: 1000 });
      }
    },
    clickClearTask: function (e) {
      ipcRenderer.send('task-clear');
      this.allVideos = [];
    },
    clickNewTaskMuti: function (e) {
      if (!this.config_save_dir) {
        this.tabPane = "setting";
        this.$message({ title: '提示', type: 'error', message: "请先设置存储路径，再开始下载视频", offset: 100, duration: 1000 });
        return;
      }
      if (this.m3u8_urls != '') {
        if (!this.splitInputReady()) {
          this.$message({ title: '提示', type: 'error', message: "请填写大于 0 的拆分数量或时长", offset: 100, duration: 1500 });
          return;
        }
        ipcRenderer.send('task-add-muti', {
          m3u8_urls: this.m3u8_urls,
          headers: this.headers,
          taskIsDelTs: this.taskIsDelTs,
          myKeyIV: '',
          taskName: '',
          split: this.splitPayload()
        });
        this.dlg_newtask_visible = false;
        this.taskName = '';
      }
      else {
        this.$message({ title: '提示', type: 'error', message: "请输入正确的M3U8-URL", offset: 100, duration: 1000 });
      }
    },
    clickOpenConfigDir: function (e) {
      ipcRenderer.send("open-config-dir");
    },
    clickItemOptData: function (e) {
      let that = e.target;
      if (!that || that.disabled) return;
      ipcRenderer.send(that.getAttribute('opt'), that.getAttribute('data'));
    },
    startStopLabel: function (video) {
      return taskState.startStopLabel(video);
    },
    isStartStopDisabled: function (video) {
      return taskState.isStartStopDisabled(video);
    },
    getPlaylistLabel: function (playlist) {
      if (!playlist || !playlist.attributes) return '';
      const attr = playlist.attributes;
      if (attr.BANDWIDTH) {
        return `码率 - ${attr.BANDWIDTH}`;
      }
      if (attr.bandwidth) {
        return `码率 - ${attr.bandwidth}`;
      }
      if (attr.RESOLUTION) {
        return `分辨率 - ${attr.RESOLUTION.width}x${attr.RESOLUTION.height}`;
      }
      if (attr.resolution) {
        return `分辨率 - ${attr.resolution.width}x${attr.resolution.height}`;
      }
      return '链接 - ' + playlist.uri;
    },
    proxyChange: function () {
      ipcRenderer.send('set-config', { key: 'config_proxy', value: this.config_proxy });
    },
    m3u8UrlChange: function () {
      this.playlists = [];
      this.playlistUri = '';
      this.addTaskMessage = "请输入M3U8视频源";
    },
    notifyTaskStatus: function (code, message) {
      this.$notify({ title: '提示', type: (code == 0 ? 'success' : 'error'), message: message, showClose: true, duration: 3000, position: 'bottom-right' });
    },
    clickOpenLogDir: function (e) {
      ipcRenderer.send('open-log-dir');
    },
    clickSelectM3U8: function (e) {
      ipcRenderer.send('open-select-m3u8');
    },
    clickSelectTSDir: function (e) {
      ipcRenderer.send('open-select-ts-dir');
    },
    clickStartMergeTS: function (e) {
      this.tsMergeMp4Dir = '';
      this.tsMergeMp4Path = '';
      this.tsMergeProgress = 0;
      this.tsMergeStatus = '';
      if (!this.config_save_dir) {
        this.tabPane = "setting";
        this.$message({ title: '提示', type: 'error', message: "请先设置存储路径，再开始下载视频", offset: 100, duration: 1000 });
        return;
      }
      ipcRenderer.send('start-merge-ts', {
        ts_files: this.ts_urls,
        mergeType: this.tsMergeType,
        name: this.tsTaskName
      });
    },
    clickClearMergeTS: function (e) {
      this.ts_dir = '';
      this.ts_urls = [];
      this.tsTaskName = '';
      this.tsMergeMp4Dir = '';
      this.tsMergeMp4Path = '';
      this.tsMergeProgress = 0;
      this.tsMergeStatus = '';
    },
    clickOpenMergeTSDir: function (e) {
      ipcRenderer.send('opendir', this.tsMergeMp4Dir);
    },
    clickPlayMergeMp4: function (e) {
      ipcRenderer.send('playvideo', this.tsMergeMp4Path);
    },
    dropM3U8File: function (e) {
      e.preventDefault();

      if (!e.dataTransfer ||
        !e.dataTransfer.files ||
        e.dataTransfer.files.length == 0) {
        return;
      }
      let p = nativeFilePath(e.dataTransfer.files[0]);
      this.m3u8_url = `file:///${p}`;
    },
    applyStoredNameWidth: function (fromConfig) {
      let local = null;
      try {
        local = localStorage.getItem(nameWidth.STORAGE_KEY);
      } catch (error) {
        local = null;
      }
      if (local != null && local !== '') return;
      if (fromConfig == null || fromConfig === '') return;
      this.taskNameWidth = nameWidth.readStoredNameWidth(fromConfig);
      try {
        localStorage.setItem(nameWidth.STORAGE_KEY, String(this.taskNameWidth));
      } catch (error) {}
    },
    persistTaskNameWidth: function () {
      try {
        localStorage.setItem(nameWidth.STORAGE_KEY, String(this.taskNameWidth));
      } catch (error) {
        // 页面里的宽度仍然保持，下面的配置文件会在重启后兜底。
      }
      ipcRenderer.send('set-config', { key: 'task_name_width', value: this.taskNameWidth });
    },
    updateNameWidthLimit: function () {
      const item = document.querySelector('.TaskList .item');
      if (!item || item.clientWidth < 200) {
        this.nameWidthLimit = 4000;
        return;
      }
      const opt = item.querySelector('.opt');
      const optWidth = opt ? (item.clientWidth - opt.offsetLeft) : 210;
      this.nameWidthLimit = nameWidth.maxNameWidthForRow(item.clientWidth, optWidth);
    },
    startTaskNameResize: function (event) {
      if (event.button !== 0) return;
      const startX = event.clientX;
      const startWidth = this.shownNameWidth;
      const that = this;
      this.updateNameWidthLimit();
      document.body.classList.add('name-col-resizing');
      const move = function (e) {
        that.taskNameWidth = nameWidth.clampNameWidth(startWidth + (e.clientX - startX), that.nameWidthLimit);
      };
      const up = function () {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        window.removeEventListener('blur', up);
        document.body.classList.remove('name-col-resizing');
        that.persistTaskNameWidth();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      window.addEventListener('blur', up);
    },
    dropTSFiles: function (e) {
      e.preventDefault();

      if (!e.dataTransfer ||
        !e.dataTransfer.files ||
        e.dataTransfer.files.length == 0) {
        return;
      }
      let _filePath = [];
      for (let index = 0; index < e.dataTransfer.files.length; index++) {
        const f = e.dataTransfer.files[index];
        const filePath = nativeFilePath(f);
        if (filePath.endsWith('.ts') || filePath.endsWith('.TS')) {
          _filePath.push(filePath);
        }
      }
      if (_filePath.length) {
        this.ts_urls = _filePath;
        this.ts_dir = `选择了 [${_filePath.length}] 个视频`;

      } else if (e.dataTransfer.files.length == 1) {
        const filePath = nativeFilePath(e.dataTransfer.files[0]);
        this.ts_dir = filePath;
        ipcRenderer.send('open-select-ts-dir', filePath);
      }
    }
  },
  computed: {
    shownNameWidth: function () {
      return nameWidth.clampNameWidth(this.taskNameWidth, this.nameWidthLimit);
    },
    taskNameLayoutStyle: function () {
      const width = this.shownNameWidth;
      const shift = width - nameWidth.DEFAULT_NAME_WIDTH;
      return {
        overflow: 'auto',
        '--name-width': width + 'px',
        '--name-shift': shift + 'px'
      };
    }
  },
  mounted: function () {
    const that = this;
    this.installEvent();
    this._onResizeName = function () { that.updateNameWidthLimit(); };
    window.addEventListener('resize', this._onResizeName);
    this.$nextTick(function () { that.updateNameWidthLimit(); });
  },
  beforeDestroy: function () {
    window.removeEventListener('resize', this._onResizeName);
  }
});

console.log(_app);
