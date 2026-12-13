// 版本号对比沿用原来的规则：最多按 4 段比较，例如 1.2.1 > 1.2.0，1.3 > 1.2.9999。
function version2float(v) {
  let va = String(v == null ? '' : v).split('.');
  if (va) {
    let result = 0;
    let base = 10000000.0;
    va.forEach(vf => {
      result = result + base * vf;
      base = base / 10000.0;
    });
    return result;
  }
  return 0;
}

function isNewerVersion(remoteVersion, localVersion) {
  if (remoteVersion == null || localVersion == null) return false;
  return version2float(remoteVersion) > version2float(localVersion);
}

// 只接受真正的 package.json。undefined、空串、HTML、拦截页都返回 null，不抛异常。
function parseRemotePackage(body) {
  if (typeof body !== 'string') return null;
  const text = body.trim();
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (!data || typeof data.version !== 'string' || !data.version.trim()) return null;
    return data;
  } catch (error) {
    return null;
  }
}

const REPO_PAGE_URL = 'https://github.com/nnn5130/M3U8-Downloader';

const DEFAULT_UPDATE_URLS = [
  'https://raw.githubusercontent.com/nnn5130/M3U8-Downloader/master/package.json'
];

// 只读本仓库 master 上的 package.json。地址不可达或内容不是版本文件时返回 null，由调用方安静结束。
async function fetchLatestPackage(got, urls, requestOptions) {
  const list = urls && urls.length ? urls : DEFAULT_UPDATE_URLS;
  for (let i = 0; i < list.length; i++) {
    try {
      const response = await got(list[i], requestOptions);
      const parsed = parseRemotePackage(response && response.body);
      if (parsed) return parsed;
    } catch (error) {
      // 换下一个地址，不把网络错误抛给定时器
    }
  }
  return null;
}

module.exports = {
  version2float,
  isNewerVersion,
  parseRemotePackage,
  fetchLatestPackage,
  DEFAULT_UPDATE_URLS,
  REPO_PAGE_URL
};
