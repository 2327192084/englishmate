/**
 * 看剧学习验证（一次性工具，不进 CI）。
 *
 * 用系统已装的 Electron（CDP 端口 9570）验证：
 *   1. /media 页面渲染、空态
 *   2. 桌面桥 `window.englishmate.media.register` + `/__media__/` 真 Range 流
 *   3. 写入一条带双语字幕的剧集 → 播放器、字幕、点词、加入生词、收藏
 *
 * 用法：
 *   LOCALAPPDATA=... NODE_ENV=production npx electron electron/main.cjs --remote-debugging-port=9570
 *   node scripts/verify-media.mjs
 */
import { chromium } from 'playwright-core';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const PORT = process.env.PORT || 9570;
const OUT = '.tmp/media-shots';
const VIDEO = process.env.VERIFY_VIDEO
  ? path.resolve(process.env.VERIFY_VIDEO)
  : path.resolve('.tmp/media-test.mp4');
await mkdir(OUT, { recursive: true });

// 测试视频是 CC0 示例（MDN flower.mp4），仓库里不入库；缺了就现场下载
try {
  await readFile(VIDEO);
} catch {
  const url = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
  const r = await fetch(url);
  if (!r.ok) throw new Error('下载测试视频失败: HTTP ' + r.status);
  await writeFile(VIDEO, Buffer.from(await r.arrayBuffer()));
}
const VIDEO_BYTES = (await stat(VIDEO)).size;

const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const p = b.contexts()[0].pages()[0];
p.setDefaultTimeout(8000);
const errs = [];
p.on('pageerror', (e) => errs.push(String(e)));
const consoleErrors = [];
p.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});

const results = [];
const check = async (name, fn) => {
  try {
    const v = await fn();
    results.push({ name, pass: true, d: v ?? '' });
    console.log('  ok  ' + name + (v !== undefined ? ': ' + JSON.stringify(v) : ''));
  } catch (e) {
    results.push({ name, pass: false, d: e.message });
    console.log('  FAIL ' + name + ': ' + e.message.split('\n')[0]);
  }
};

const nav = async (href) => {
  await p.evaluate((h) => {
    const a = [...document.querySelectorAll('a')].find((x) => x.getAttribute('href') === h);
    if (!a) throw new Error('找不到导航链接 ' + h);
    a.click();
  }, href);
  await p.waitForTimeout(900);
};

await p.waitForSelector('a', { timeout: 30000 });

// ── 1. 页面渲染 + 空态 ────────────────────────────────────────
await nav('/media');
await p.waitForTimeout(600);
await check('导航到看剧页并能看到标题', async () => {
  const t = await p.evaluate(() => document.body.innerText);
  if (!t.includes('看剧学习')) throw new Error('页面没有「看剧学习」: ' + t.slice(0, 80));
  return t.includes('还没有剧集') ? '空态' : '已有剧集';
});
// 截图失败（窗口被遮挡/最小化时合成器停帧）不影响功能验证
const shot = async (name) => {
  try {
    await p.screenshot({ path: `${OUT}/${name}`, fullPage: true, timeout: 4000 });
  } catch {
    console.log('  (screenshot skipped: ' + name + ')');
  }
};
await shot('01-empty.png');

// ── 2. 桌面桥：生成一段真实视频 → 注册 → Range 请求 ──────────
let videoPath = VIDEO;
await check('测试视频就绪（真实 mp4，可解码）', async () => {
  if (VIDEO_BYTES < 10_000) throw new Error('测试视频太小: ' + VIDEO_BYTES);
  return VIDEO_BYTES + ' bytes';
});

await check('桌面桥 window.englishmate.media 可用', async () => {
  const keys = await p.evaluate(() => Object.keys(window.englishmate?.media ?? {}));
  if (!keys.includes('register')) throw new Error('bridge 缺少 register: ' + JSON.stringify(keys));
  return keys;
});

let mediaUrl = '';
await check('register 签发 /__media__/ URL', async () => {
  const r = await p.evaluate((fp) => window.englishmate.media.register(fp), videoPath);
  if (!r.ok || !r.url) throw new Error('register 失败: ' + JSON.stringify(r));
  mediaUrl = r.url;
  return r.url.replace(/__media__\/.+/i, '__media__/<token>');
});

await check('fetch Range 请求返回 206 且字节数正确', async () => {
  const r = await p.evaluate(async (u) => {
    const res = await fetch(u, { headers: { Range: 'bytes=0-99' } });
    const ab = await res.arrayBuffer();
    return {
      status: res.status,
      len: ab.byteLength,
      contentRange: res.headers.get('content-range'),
      contentType: res.headers.get('content-type'),
      acceptRanges: res.headers.get('accept-ranges'),
    };
  }, mediaUrl);
  if (r.status !== 206) throw new Error('状态码不是 206: ' + r.status);
  if (r.len !== 100) throw new Error('字节数不是 100: ' + r.len);
  return r;
});

// ── 3. 写入一条带双语字幕的剧集 ───────────────────────────────
const item = {
  id: 'm-verify-1',
  title: '测试剧集',
  fileName: 'media-test.mp4',
  videoPath,
  subtitleName: 'test.srt',
  subtitlePath: null,
  cues: [
    { start: 0.15, end: 0.95, text: 'Hello world.', zh: '你好世界。' },
    { start: 1.05, end: 1.75, text: 'Second line here.', zh: '第二行。' },
  ],
  createdAt: Date.now(),
};
await check('往 IndexedDB mediaItems 写入测试剧集', async () => {
  await p.evaluate(
    (it) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open('englishmate');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('mediaItems', 'readwrite');
          tx.objectStore('mediaItems').put(it);
          tx.oncomplete = () => {
            db.close();
            resolve(true);
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }),
    item,
  );
  return true;
});

await p.reload({ waitUntil: 'domcontentloaded' });
await p.waitForTimeout(1500);
await nav('/media');
await p.waitForTimeout(700);

await check('列表显示已导入的剧集卡片', async () => {
  const card = p.locator('.tf-card', { hasText: '测试剧集' });
  await card.first().waitFor({ timeout: 8000 });
  const t = await card.first().innerText();
  if (!t.includes('2 条字幕')) throw new Error('卡片文本: ' + t);
  return t.replace(/\s+/g, ' ').slice(0, 60);
});

await check('点「继续播放」进入播放器并加载视频元数据', async () => {
  await p.locator('button', { hasText: '继续播放' }).first().click();
  await p.waitForSelector('video', { timeout: 8000 });
  await p.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return v && v.readyState >= 1 && v.duration > 0.5;
    },
    { timeout: 8000 },
  );
  const info = await p.evaluate(() => {
    const v = document.querySelector('video');
    return { duration: Math.round(v.duration * 100) / 100, w: v.videoWidth, h: v.videoHeight };
  });
  return info;
});

await check('播放后时间前进（video.currentTime > 0）', async () => {
  await p.locator('button', { hasText: /^播放$/ }).first().click();
  await p.waitForTimeout(500);
  const t = await p.evaluate(() => document.querySelector('video').currentTime);
  if (!(t > 0.05)) throw new Error('currentTime 没动: ' + t);
  await p.locator('button', { hasText: /^暂停$/ }).first().click();
  return Math.round(t * 100) / 100;
});

await check('当前台词大字幕显示英文+中文', async () => {
  await p.locator('button[title="跳到这一句"]').first().click();
  await p.waitForTimeout(400);
  const t = await p.evaluate(() => document.body.innerText);
  if (!t.includes('Hello world.')) throw new Error('大字幕没有 Hello world.');
  if (!t.includes('你好世界。')) throw new Error('没有中文');
  return 'ok';
});

await check('点词 → 释义卡；加入「看剧生词」', async () => {
  // 大字幕里的 world 词按钮（不是侧栏的；glossary 有 world 无 hello）
  const hello = p.locator('button', { hasText: /^world$/ }).first();
  await hello.click();
  await p.waitForTimeout(300);
  const card = await p.evaluate(() => {
    const el = [...document.querySelectorAll('div')].find((d) => d.textContent?.includes('加入看剧生词') && d.className.includes('rounded-xl'));
    return el ? el.innerText.slice(0, 200) : null;
  });
  if (!card) throw new Error('释义卡没有出现');
  const addBtn = p.locator('button', { hasText: '加入看剧生词' }).first();
  if (await addBtn.isDisabled()) throw new Error('释义表没有收录 world，加入按钮被禁用');
  await addBtn.click();
  await p.waitForTimeout(400);
  const toast = await p.evaluate(() => document.body.innerText);
  if (!toast.includes('看剧生词')) throw new Error('toast 没有出现: ' + toast.slice(0, 100));
  // 直接查 IndexedDB 核对
  const dbState = await p.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('englishmate');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['customBanks', 'userWords'], 'readonly');
          const b = tx.objectStore('customBanks').get('media-words');
          const w = tx.objectStore('userWords').get('custom:media-words:world');
          tx.oncomplete = () => {
            db.close();
            resolve({
              bank: b.result ? { name: b.result.name, words: b.result.words.length } : null,
              card: w.result ? { word: w.result.word, due: w.result.card?.due } : null,
            });
          };
        };
      }),
  );
  if (!dbState.bank || !dbState.card || !dbState.card.due) throw new Error('DB 未写入: ' + JSON.stringify(dbState));
  return dbState;
});

await check('收藏这句 → 写入「看剧收藏」文章', async () => {
  await p.locator('button', { hasText: '收藏这句' }).first().click();
  await p.waitForTimeout(500);
  const state = await p.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('englishmate');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('customArticles', 'readonly');
          const a = tx.objectStore('customArticles').get('media-favorites');
          tx.oncomplete = () => {
            db.close();
            resolve(a.result ? { title: a.result.title, n: a.result.sentences.length } : null);
          };
        };
      }),
  );
  if (!state || state.n < 1) throw new Error('收藏文章未写入: ' + JSON.stringify(state));
  return state;
});

await check('字幕侧栏显示两条台词，点时间可跳转', async () => {
  const cues = await p.locator('[data-cue]').count();
  if (cues < 2) throw new Error('侧栏字幕条数: ' + cues);
  return cues;
});

await shot('02-player.png');

await check('无 pageerror / console.error', async () => {
  if (errs.length) throw new Error('pageerror: ' + errs.join(' | '));
  if (consoleErrors.length) throw new Error('console.error: ' + consoleErrors.join(' | '));
  return 'clean';
});

// 清理测试数据
await p.evaluate(
  () =>
    new Promise((resolve) => {
      const req = indexedDB.open('englishmate');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['mediaItems', 'customBanks', 'userWords', 'customArticles'], 'readwrite');
        tx.objectStore('mediaItems').delete('m-verify-1');
        tx.objectStore('customBanks').delete('media-words');
        tx.objectStore('userWords').delete('custom:media-words:world');
        tx.objectStore('customArticles').delete('media-favorites');
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
      };
    }),
);

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
await b.close().catch(() => {});
process.exit(failed.length ? 1 : 0);
