// 下载列表里「名称」原来写死 130px，时间在 250px、状态在 500px。
// 拖动只改变名称宽度，时间和状态按同样的增量平移，原来的间距保持不变。
const DEFAULT_NAME_WIDTH = 130;
const MIN_NAME_WIDTH = 72;
const STORAGE_KEY = 'm3u8.taskNameWidth';
const TIME_LEFT = 250;
const STATUS_LEFT = 500;
// 「状态：已完成」大约占这么宽，避免名称拖进右侧操作按钮。
const STATUS_VISIBLE = 96;
const OPT_GAP = 8;

function clampNameWidth(width, maxWidth) {
  let max = Number(maxWidth);
  if (!Number.isFinite(max)) max = 4000;
  max = Math.max(MIN_NAME_WIDTH, max);
  const n = Math.round(Number(width));
  if (!Number.isFinite(n)) return Math.min(DEFAULT_NAME_WIDTH, max);
  return Math.min(max, Math.max(MIN_NAME_WIDTH, n));
}

function maxNameWidthForRow(itemWidth, optWidth) {
  const item = Number(itemWidth);
  const opt = Number(optWidth);
  if (!Number.isFinite(item) || item <= 0) return 4000;
  const buttons = Number.isFinite(opt) && opt > 0 ? opt : 210;
  const limit = item - buttons - OPT_GAP;
  const max = limit - STATUS_VISIBLE - (STATUS_LEFT - DEFAULT_NAME_WIDTH);
  return Math.max(MIN_NAME_WIDTH, Math.floor(max));
}

function readStoredNameWidth(raw) {
  if (raw == null || raw === '') return DEFAULT_NAME_WIDTH;
  return clampNameWidth(raw, 4000);
}

module.exports = {
  DEFAULT_NAME_WIDTH,
  MIN_NAME_WIDTH,
  STORAGE_KEY,
  TIME_LEFT,
  STATUS_LEFT,
  clampNameWidth,
  maxNameWidthForRow,
  readStoredNameWidth
};
