/**
 * 下载看剧学习所需的 ffmpeg / ffprobe 到 vendor/ffmpeg/（不随 git 提交，release 打包时复制到
 * release/EnglishMate/resources/ffmpeg/）。
 *
 * 用法：npm run fetch:ffmpeg
 *
 * 已存在且能跑 `-version` 时跳过；设置 FORCE=1 强制重新下载。
 * Windows x64：ffmpeg 6.1.1-essentials（gyan.dev 构建，含 libx264/AAC），
 * ffprobe 4.0.2（ffprobe-static 3.1.0 内的 win32/x64 版本）。
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'vendor', 'ffmpeg');
const TMP = path.join(ROOT, '.tmp', 'ffmpeg-dl');
const FORCE = process.env.FORCE === '1';

const FFMPEG_GZ = 'https://cdn.npmmirror.com/binaries/ffmpeg-static/b6.1.1/ffmpeg-win32-x64.gz';
const FFPROBE_TGZ = 'https://registry.npmmirror.com/ffprobe-static/-/ffprobe-static-3.1.0.tgz';

const exe = (name) => path.join(OUT, `${name}.exe`);

async function works(p) {
  try {
    await stat(p);
    execFileSync(p, ['-version'], { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

async function download(url, dest) {
  console.log(`  ↓ ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败 ${res.status}: ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(dest, buf);
  return buf;
}

/** 从 tar（.tgz 解压后）中找出指定后缀的条目并返回内容 */
function extractFromTar(tarBuf, suffix) {
  let off = 0;
  while (off + 512 <= tarBuf.length) {
    const nameEnd = tarBuf.indexOf(0, off);
    const name = tarBuf.subarray(off, nameEnd).toString('utf8');
    if (!name) break;
    const sizeStr = tarBuf.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const dataStart = off + 512;
    if (name.endsWith(suffix)) {
      return tarBuf.subarray(dataStart, dataStart + size);
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return null;
}

async function main() {
  await mkdir(OUT, { recursive: true });
  await mkdir(TMP, { recursive: true });

  const needFfmpeg = FORCE || !(await works(exe('ffmpeg')));
  const needFfprobe = FORCE || !(await works(exe('ffprobe')));
  if (!needFfmpeg && !needFfprobe) {
    console.log('✓ vendor/ffmpeg 已就绪（ffmpeg / ffprobe）');
    return;
  }

  if (needFfmpeg) {
    console.log('下载 ffmpeg…');
    const gz = path.join(TMP, 'ffmpeg-win32-x64.gz');
    let buf;
    try {
      buf = await readFile(gz);
    } catch {
      buf = await download(FFMPEG_GZ, gz);
    }
    const exeBuf = gunzipSync(buf);
    await writeFile(exe('ffmpeg'), exeBuf);
    console.log(`  ✓ ffmpeg.exe ${(exeBuf.length / 1048576).toFixed(1)} MB`);
  }

  if (needFfprobe) {
    console.log('下载 ffprobe…');
    const tgzPath = path.join(TMP, 'ffprobe-static.tgz');
    let tgz;
    try {
      tgz = await readFile(tgzPath);
    } catch {
      tgz = await download(FFPROBE_TGZ, tgzPath);
    }
    const tar = gunzipSync(tgz);
    const exeBuf = extractFromTar(tar, 'win32/x64/ffprobe.exe') || extractFromTar(tar, '/ffprobe.exe');
    if (!exeBuf) throw new Error('压缩包里没找到 ffprobe.exe');
    await writeFile(exe('ffprobe'), exeBuf);
    console.log(`  ✓ ffprobe.exe ${(exeBuf.length / 1048576).toFixed(1)} MB`);
  }

  await rm(path.join(TMP, 'ffprobe-static-3.1.0.tgz'), { force: true });
  for (const n of ['ffmpeg', 'ffprobe']) {
    if (!(await works(exe(n)))) throw new Error(`${n}.exe 下载后仍无法运行`);
  }
  console.log('✓ vendor/ffmpeg 就绪');
}

main().catch((err) => {
  console.error('✗ fetch-ffmpeg 失败:', err.message);
  process.exit(1);
});
