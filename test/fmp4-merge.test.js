const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { Parser } = require('m3u8-parser');
const ffmpeg = require('fluent-ffmpeg');
const got = require('got');
const initSegment = require('../lib/init-segment');
const taskState = require('../lib/task-state');

const ffmpegBin = process.env.M3U8_FFMPEG || 'ffmpeg';

function parsePlaylist(text) {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

function playlistDuration(segments) {
  return segments.reduce((sum, segment) => sum + (Number(segment.duration) || 0), 0);
}

class FFmpegStreamReadable extends Readable {
  constructor(opt) {
    super(opt);
  }
  _read() {}
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mergeFiles(files, outPath) {
  return new Promise((resolve, reject) => {
    const input = new FFmpegStreamReadable(null);
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    ffmpeg(input)
      .setFfmpegPath(ffmpegBin)
      .videoCodec('copy')
      .audioCodec('copy')
      .format('mp4')
      .save(outPath)
      .on('error', finish)
      .on('end', () => finish());
    (async () => {
      for (let i = 0; i < files.length; i++) {
        input.push(fs.readFileSync(files[i]));
        while (input._readableState.length > 0) await sleep(20);
      }
      input.push(null);
    })().catch(finish);
  });
}

function probe(file) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    file
  ], { encoding: 'utf8' });
  return JSON.parse(out);
}

function assertPlayable(file, expectedDuration, label) {
  const info = probe(file);
  const duration = Number(info.format && info.format.duration);
  const codecs = (info.streams || []).map(stream => stream.codec_type);
  assert.ok(Math.abs(duration - expectedDuration) <= 0.5, label + ' duration ' + duration + ' expected ' + expectedDuration);
  assert.ok(codecs.indexOf('video') >= 0, label + ' missing video');
  assert.ok(codecs.indexOf('audio') >= 0, label + ' missing audio');
  execFileSync(ffmpegBin, ['-v', 'error', '-i', file, '-f', 'null', '-'], { stdio: 'pipe' });
}

function generate(kind, dir) {
  const playlist = path.join(dir, kind + '.m3u8');
  const args = [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '6', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-g', '30', '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_list_size', '0'
  ];
  if (kind === 'fmp4') {
    args.push(
      '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'init.mp4',
      '-hls_segment_filename', path.join(dir, 'seg-%d.m4s')
    );
  } else {
    args.push('-hls_segment_filename', path.join(dir, 'ts-%d.ts'));
  }
  args.push(playlist);
  execFileSync(ffmpegBin, args, { stdio: 'ignore' });
  const text = fs.readFileSync(playlist, 'utf8').split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.charAt(0) === '#') return trimmed;
    return path.basename(trimmed.split('?')[0]);
  }).join('\n');
  fs.writeFileSync(playlist, text);
  return text;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-fmp4-'));
  const mediaDir = path.join(root, 'media');
  fs.mkdirSync(mediaDir);
  const fmp4Text = generate('fmp4', mediaDir);
  const tsText = generate('ts', mediaDir);
  const files = new Map();
  fs.readdirSync(mediaDir).forEach(name => {
    files.set(name, fs.readFileSync(path.join(mediaDir, name)));
  });
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname.split('/').pop() || '');
    const body = files.get(name);
    if (!body) {
      res.statusCode = 404;
      res.end('missing');
      return;
    }
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  try {
    const fmp4 = parsePlaylist(fmp4Text);
    const ts = parsePlaylist(tsText);
    assert.ok(fmp4.segments.length >= 3, 'expected several fmp4 segments, got ' + fmp4.segments.length);
    assert.strictEqual(taskState.initGroups(fmp4.segments).length, 1);
    assert.strictEqual(fmp4.segments[0].map.uri, 'init.mp4');
    assert.deepStrictEqual(taskState.initGroups(ts.segments), []);
    const wholeDuration = playlistDuration(fmp4.segments);

    const bareDir = path.join(root, 'bare');
    fs.mkdirSync(bareDir);
    const bareFiles = fmp4.segments.map((segment, index) => {
      const name = path.basename(String(segment.uri).split('?')[0]);
      const dest = path.join(bareDir, taskState.segmentFileName(index));
      fs.writeFileSync(dest, files.get(name));
      return dest;
    });
    let bareFailed = false;
    try {
      await mergeFiles(bareFiles, path.join(bareDir, 'bare.mp4'));
    } catch (error) {
      bareFailed = true;
      assert.ok(/invalid data/i.test(String(error && error.message)), String(error && error.message));
    }
    assert.strictEqual(bareFailed, true, 'fmp4 fragments without init should not merge');

    async function materialize(dest, segments, playlistName) {
      fs.mkdirSync(dest, { recursive: true });
      const before = segments.map((segment, index) => {
        const name = path.basename(String(segment.uri).split('?')[0]);
        const bytes = files.get(name);
        const destFile = path.join(dest, taskState.segmentFileName(index));
        fs.writeFileSync(destFile, bytes);
        return { destFile: destFile, bytes: Buffer.from(bytes) };
      });
      const saved = await initSegment.ensureInitializationSegments({
        dir: dest,
        playlistUrl: base + playlistName,
        segments: segments,
        fs: fs,
        fetchBytes: (uri, byterange) => initSegment.fetchResourceBytes(uri, {
          got: got,
          byterange: byterange,
          timeout: { request: 10000 }
        })
      });
      before.forEach(item => {
        assert.deepStrictEqual(fs.readFileSync(item.destFile), item.bytes, item.destFile);
      });
      const again = await initSegment.ensureInitializationSegments({
        dir: dest,
        playlistUrl: base + playlistName,
        segments: segments,
        fs: fs,
        fetchBytes: async () => {
          throw new Error('init was downloaded again');
        }
      });
      assert.strictEqual(again.downloaded, 0);
      before.forEach(item => {
        assert.deepStrictEqual(fs.readFileSync(item.destFile), item.bytes, item.destFile);
      });
      return saved;
    }

    const wholeDir = path.join(root, 'whole');
    const savedWhole = await materialize(wholeDir, fmp4.segments, 'fmp4.m3u8');
    assert.strictEqual(savedWhole.downloaded, 1);
    const initPath = path.join(wholeDir, taskState.initFileName(0));
    const initBytes = fs.readFileSync(initPath);
    assert.strictEqual(initBytes.subarray(4, 8).toString(), 'ftyp');
    assert.deepStrictEqual(initBytes, files.get('init.mp4'));
    assert.notStrictEqual(fs.readFileSync(path.join(wholeDir, taskState.segmentFileName(0))).subarray(4, 8).toString(), 'ftyp');
    const wholeInputs = taskState.mergeInputFiles(wholeDir, fmp4.segments);
    const ordered = taskState.orderFragmentFiles(wholeInputs.filter(file => !taskState.isInitFile(file)), fs);
    assert.deepStrictEqual(ordered, wholeInputs);
    const wholeOut = path.join(wholeDir, 'whole.mp4');
    await mergeFiles(wholeInputs, wholeOut);
    assertPlayable(wholeOut, wholeDuration, 'unsplit fmp4');

    const plan = taskState.describeSplit(fmp4.segments, { enabled: true, mode: 'count', count: 2 });
    assert.strictEqual(plan.applied, true);
    assert.ok(plan.parts[plan.parts.length - 1].start > 0, 'last part should start after the first segments');
    for (let partIndex = 0; partIndex < plan.parts.length; partIndex++) {
      const part = plan.parts[partIndex];
      const sliced = fmp4.segments.slice(part.start, part.end);
      const partDir = path.join(root, 'part-' + partIndex);
      await materialize(partDir, sliced, 'fmp4.m3u8');
      const firstMedia = fs.readFileSync(path.join(partDir, taskState.segmentFileName(0)));
      const sourceName = path.basename(String(sliced[0].uri).split('?')[0]);
      assert.deepStrictEqual(firstMedia, files.get(sourceName));
      assert.notStrictEqual(firstMedia.subarray(4, 8).toString(), 'ftyp');
      const partInputs = taskState.mergeInputFiles(partDir, sliced);
      assert.strictEqual(path.basename(partInputs[0]), taskState.initFileName(0));
      const partOut = path.join(partDir, 'part.mp4');
      await mergeFiles(partInputs, partOut);
      assertPlayable(partOut, playlistDuration(sliced), 'split part ' + partIndex);
    }

    const tsDir = path.join(root, 'ts');
    fs.mkdirSync(tsDir);
    ts.segments.forEach((segment, index) => {
      const name = path.basename(String(segment.uri).split('?')[0]);
      fs.writeFileSync(path.join(tsDir, taskState.segmentFileName(index)), files.get(name));
    });
    const tsInputs = taskState.mergeInputFiles(tsDir, ts.segments);
    assert.deepStrictEqual(tsInputs.map(file => path.basename(file)), ts.segments.map((_, index) => taskState.segmentFileName(index)));
    const tsOut = path.join(tsDir, 'ts.mp4');
    await mergeFiles(tsInputs, tsOut);
    assertPlayable(tsOut, playlistDuration(ts.segments), 'mpegts');
    console.log('fmp4 and mpegts merges matched playlist duration', {
      fmp4: wholeDuration,
      parts: plan.parts.map(part => playlistDuration(fmp4.segments.slice(part.start, part.end))),
      ts: playlistDuration(ts.segments)
    });
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
