/**
 * 验证「已安装的 EnglishMate」这份桌面包能真正跑起来。
 *
 * 与 smoke.cjs 的区别：smoke.cjs 测仓库里的 electron/main.cjs 直接拉起；
 * 这里测的是**安装/分发目录**（ISCC 编译的安装包装出来的那种布局），
 * 断言同源（app://englishmate）与数据可见性。
 *
 * 用 playwright 拉起 EnglishMate.exe，检查：
 *  1. 页面渲染出来了（不是白屏）
 *  2. origin 是 app://englishmate（IndexedDB 数据与 origin 绑定，origin 一变
 *     库名就从 app_englishmate_0 变掉，进度当场不可见）
 *  3. IndexedDB 里能读到之前的库（englishmate 库存在）
 *  4. 例句/文章资源能被 fetch 到
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { _electron } = require('playwright-core');

// 用法：node electron/verify-desktop.cjs [exe 所在目录]
// 不传参数时验证「已安装」的那份；传 release/EnglishMate 可以验证待分发的包
const APP_DIR = process.argv[2] || path.join(process.env.LOCALAPPDATA, 'Programs', 'EnglishMate');
const EXE = path.join(APP_DIR, 'EnglishMate.exe');
const SHOTS = path.join(__dirname, '..', '.tmp', 'desktop-shots');

const log = (...a) => console.log(...a);

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  if (!fs.existsSync(EXE)) throw new Error('找不到 EnglishMate.exe: ' + EXE);

  // 本地夹具服务器：验证 RSS 抓取（fetchFeed）与远程媒体同源代理（registerRemote + Range）。
  // 全走 127.0.0.1，不依赖外网。
  const FIXTURE_BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  let server;
  server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/feed.xml') {
      const port = server.address().port;
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title>Verify Podcast</title><description>fixture</description><link>http://127.0.0.1:${port}/</link>
<item><title>Episode One</title><guid>ep-1</guid><pubDate>Mon, 21 Dec 2026 10:00:00 GMT</pubDate>
<itunes:duration>01:02</itunes:duration>
<enclosure url="http://127.0.0.1:${port}/ep1.mp3" type="audio/mpeg" length="1000"/>
</item></channel></rss>`;
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      res.end(xml);
      return;
    }
    if (u.pathname === '/ep1.mp3') {
      const range = req.headers.range;
      const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), FIXTURE_BYTES.length - 1) : FIXTURE_BYTES.length - 1;
        if (start > end || start >= FIXTURE_BYTES.length) {
          res.writeHead(416, { 'content-range': `bytes */${FIXTURE_BYTES.length}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'content-type': 'audio/mpeg',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${FIXTURE_BYTES.length}`,
          'content-length': end - start + 1,
        });
        res.end(FIXTURE_BYTES.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'accept-ranges': 'bytes',
        'content-length': FIXTURE_BYTES.length,
      });
      res.end(FIXTURE_BYTES);
      return;
    }
    if (u.pathname === '/transcript.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Hello transcript line one.\nHello transcript line two.\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const fixturePort = server.address().port;
  const feedUrl = `http://127.0.0.1:${fixturePort}/feed.xml`;
  const audioUrl = `http://127.0.0.1:${fixturePort}/ep1.mp3`;
  const transcriptUrl = `http://127.0.0.1:${fixturePort}/transcript.txt`;

  // 用独立的数据目录验证：不和用户正在运行的正式应用抢单实例锁，也不动用户的真实数据
  const verifyUserData = path.join(__dirname, '..', '.tmp', 'verify-userdata');
  fs.rmSync(verifyUserData, { recursive: true, force: true });

  const app = await _electron.launch({
    executablePath: EXE,
    args: ['--no-sandbox'],
    env: { ...process.env, ENGLISHMATE_USER_DATA: verifyUserData },
    timeout: 60000,
  });

  const win = await app.firstWindow({ timeout: 60000 });

  // 控制台错误从第一个窗口就挂上监听：放到最后才挂会漏掉首屏加载期的资源 404，
  // 而首屏恰恰是最容易因为 dist 拷漏文件而报错的地方。
  const consoleErrors = [];
  win.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  win.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e)));

  await win.waitForLoadState('domcontentloaded');
  await new Promise((r) => setTimeout(r, 3500));

  const check = async (name, fn) => {
    const v = await fn();
    log('  ok  ' + name + (v !== undefined ? ': ' + JSON.stringify(v) : ''));
  };

  try {
    await check('页面已渲染（非白屏）', async () => {
      const text = await win.evaluate(() => document.body.innerText.slice(0, 200));
      if (!text.includes('开始练习')) throw new Error('停留于: ' + text.slice(0, 80));
      return 'ok';
    });

    await check('origin 是 app://englishmate（IndexedDB 数据可见）', async () => {
      const o = await win.evaluate(() => window.location.origin);
      // 这条钉的是 origin 与库名的绑定。origin 一变，IndexedDB 就是另一个库
      // （app_englishmate_0 → app_xxx_0），用户的学习进度当场不可见。
      if (o !== 'app://englishmate') throw new Error('origin=' + o);
      return o;
    });

    await check('preload 生效 / Node 已隔离', async () => {
      const r = await win.evaluate(() =>
        JSON.stringify({
          desktop: !!(window.englishmate && window.englishmate.isDesktop),
          node: typeof process !== 'undefined' || typeof require !== 'undefined',
        }),
      );
      const o = JSON.parse(r);
      if (!o.desktop) throw new Error('window.englishmate.isDesktop 缺失');
      if (o.node) throw new Error('Node 未被隔离');
      return o;
    });

    await check('旧学习数据可见（englishmate 库能打开并读出条数）', async () => {
      const r = await win.evaluate(
        () =>
          new Promise((res) => {
            const t = setTimeout(() => res('timeout'), 8000);
            const finish = (v) => {
              clearTimeout(t);
              res(v);
            };
            try {
              const q = indexedDB.open('englishmate');
              q.onerror = () => finish('err:' + (q.error && q.error.name));
              q.onsuccess = async () => {
                const db = q.result;
                const names = Array.from(db.objectStoreNames);
                const count = (store) =>
                  new Promise((ok) => {
                    try {
                      const rq = db.transaction(store, 'readonly').objectStore(store).count();
                      rq.onsuccess = () => ok(rq.result);
                      rq.onerror = () => ok(-1);
                    } catch {
                      ok(-1);
                    }
                  });
                // 只读条数，不碰内容：验证脚本不该写用户的库
                const out = { version: db.version, stores: names.length };
                for (const s of ['userWords', 'sessions', 'achievements', 'settings']) {
                  out[s] = names.includes(s) ? await count(s) : -1;
                }
                db.close();
                finish(JSON.stringify(out));
              };
            } catch (e) {
              finish('throw:' + e.message);
            }
          }),
      );
      if (typeof r !== 'string' || !r.startsWith('{')) throw new Error(String(r));
      const o = JSON.parse(r);
      // 表存在但空：说明这是个全新配置（或者数据真没了）。两种都值得看见，
      // 但只有「schema 都读不出来」才算失败——那是包坏了，不是用户还没开始学。
      if (!o.stores) throw new Error('读不到任何表，schema 丢失：' + r);
      return o;
    });

    await check('新产物 article-glossary.json 可被页面加载', async () => {
      const r = await win.evaluate(async () => {
        const res = await fetch('./dicts/article-glossary.json');
        if (!res.ok) return 'status:' + res.status;
        const j = await res.json();
        return JSON.stringify({
          entries: Object.keys(j.entries || {}).length,
          variants: Object.keys(j.variants || {}).length,
        });
      });
      const o = JSON.parse(r);
      if (!o.entries || o.entries < 1000) throw new Error('词条数异常: ' + r);
      return o;
    });

    await check('句子练习页存在（本轮新页面）', async () => {
      const has = await win.evaluate(() => {
        const as = Array.from(document.querySelectorAll('a'));
        return as.some((a) => (a.getAttribute('href') || '').includes('/sentences'));
      });
      if (!has) throw new Error('导航里找不到 /sentences');
      return 'ok';
    });

    await check('导航含 /media 且 media preload 桥可用', async () => {
      const r = await win.evaluate(() => ({
        nav: Array.from(document.querySelectorAll('a')).some((a) => (a.getAttribute('href') || '') === '/media'),
        keys: Object.keys(window.englishmate?.media ?? {}),
      }));
      if (!r.nav) throw new Error('导航里找不到 /media');
      for (const k of [
        'pickVideo',
        'pickSubtitle',
        'readSubtitle',
        'register',
        'probe',
        'ensurePlayable',
        'cancelJob',
        'jobStatus',
        'extractSubtitle',
        'cacheInfo',
        'clearCache',
        'onJob',
        'findSubtitle',
        'getPathForFile',
        'registerRemote',
        'fetchFeed',
        'fetchText',
      ]) {
        if (!r.keys.includes(k)) throw new Error('media 桥缺方法 ' + k);
      }
      for (const f of ['ffmpeg.exe', 'ffprobe.exe']) {
        const p = path.join(APP_DIR, 'resources', 'ffmpeg', f);
        if (!fs.existsSync(p)) throw new Error('缺随包分量 resources/ffmpeg/' + f + '（转码与内嵌字幕提取不可用）');
      }
      return r.keys;
    });

    await check('看剧媒体流式协议：Range 206 / 越界 416', async () => {
      // 用一段真实字节测试 __media__ 路由；不依赖任何示例视频
      const probe = path.join(SHOTS, 'range-probe.webm');
      const bytes = Buffer.alloc(1000);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
      fs.writeFileSync(probe, bytes);
      const r = await win.evaluate(
        async ({ fp, expected }) => {
          const reg = await window.englishmate.media.register(fp);
          if (!reg.ok || !reg.url) return { error: 'register: ' + JSON.stringify(reg) };
          const res = await fetch(reg.url, { headers: { Range: 'bytes=10-19' } });
          const ab = new Uint8Array(await res.arrayBuffer());
          const bad = await fetch(reg.url, { headers: { Range: 'bytes=5000-6000' } });
          return {
            status: res.status,
            len: ab.byteLength,
            contentRange: res.headers.get('content-range'),
            acceptRanges: res.headers.get('accept-ranges'),
            firstByte: ab[0],
            expectFirst: expected,
            badStatus: bad.status,
          };
        },
        { fp: probe, expected: 10 % 251 },
      );
      if (r.error) throw new Error(r.error);
      if (r.status !== 206) throw new Error('Range 状态码=' + r.status);
      if (r.len !== 10) throw new Error('Range 字节数=' + r.len);
      if (r.contentRange !== 'bytes 10-19/1000') throw new Error('Content-Range=' + r.contentRange);
      if (r.firstByte !== r.expectFirst) throw new Error('字节内容不对: ' + r.firstByte);
      if (r.badStatus !== 416) throw new Error('越界 Range 状态码=' + r.badStatus);
      // 416 是故意触发的负例，Chromium 会自动往控制台写一条 "Failed to load resource"；
      // 那是验证脚本造成的，不是应用错误——只剔除这一条，其它错误照旧会让最后一项失败。
      for (let i = consoleErrors.length - 1; i >= 0; i -= 1) {
        if (/416|Requested Range Not Satisfiable/.test(consoleErrors[i])) consoleErrors.splice(i, 1);
      }
      fs.unlinkSync(probe);
      return { contentRange: r.contentRange, badStatus: r.badStatus };
    });

    await check('RSS 抓取 + 文字稿抓取（fetchText）+ 远程媒体同源代理（__remote__ Range 206）', async () => {
      const r = await win.evaluate(
        async ({ feed, audio, transcript }) => {
          const f = await window.englishmate.media.fetchFeed(feed);
          const tx = await window.englishmate.media.fetchText(transcript);
          const reg = await window.englishmate.media.registerRemote(audio, 'audio');
          if (!reg.ok || !reg.url) return { error: 'registerRemote: ' + JSON.stringify(reg), feed: f, tx };
          const res = await fetch(reg.url, { headers: { Range: 'bytes=5-14' } });
          const ab = new Uint8Array(await res.arrayBuffer());
          const head = await fetch(reg.url, { method: 'HEAD' });
          return {
            feedOk: f.ok,
            feedHasTitle: typeof f.text === 'string' && f.text.includes('Verify Podcast'),
            feedHasEnc: typeof f.text === 'string' && f.text.includes('/ep1.mp3'),
            txOk: tx.ok === true,
            txHasText: typeof tx.text === 'string' && tx.text.includes('Hello transcript line two.'),
            txContentType: tx.contentType,
            remoteUrl: reg.url.startsWith('app://englishmate/__remote__/') ? 'same-origin' : reg.url,
            status: res.status,
            len: ab.byteLength,
            contentRange: res.headers.get('content-range'),
            acceptRanges: res.headers.get('accept-ranges'),
            firstByte: ab[0],
            contentType: res.headers.get('content-type'),
            headStatus: head.status,
          };
        },
        { feed: feedUrl, audio: audioUrl, transcript: transcriptUrl },
      );
      if (r.error) throw new Error(r.error);
      if (!r.feedOk) throw new Error('fetchFeed 失败: ' + JSON.stringify(r.feed));
      if (!r.feedHasTitle || !r.feedHasEnc) throw new Error('RSS 文本缺少标题或 enclosure: ' + JSON.stringify(r));
      if (!r.txOk || !r.txHasText) throw new Error('fetchText 失败: ' + JSON.stringify(r));
      if (r.remoteUrl !== 'same-origin') throw new Error('远程地址不是同源代理: ' + r.remoteUrl);
      if (r.status !== 206 || r.len !== 10) throw new Error(`Range 代理响应异常: ${r.status}/${r.len}`);
      if (r.contentRange !== 'bytes 5-14/1000') throw new Error('Content-Range=' + r.contentRange);
      if (r.firstByte !== 5) throw new Error('代理字节内容不对: ' + r.firstByte);
      if (r.acceptRanges !== 'bytes') throw new Error('Accept-Ranges=' + r.acceptRanges);
      if (r.headStatus !== 200) throw new Error('HEAD 状态=' + r.headStatus);
      return { contentRange: r.contentRange, contentType: r.contentType, head: r.headStatus, transcript: r.txContentType };
    });

    await check('同名字幕自动匹配（findSubtitle IPC）', async () => {
      const video = path.join(SHOTS, 'sibling-probe.mp4');
      const en = path.join(SHOTS, 'sibling-probe.en.srt');
      const zh = path.join(SHOTS, 'sibling-probe.chs.srt');
      const noise = path.join(SHOTS, 'sibling-probe010.srt');
      fs.writeFileSync(video, Buffer.alloc(16));
      fs.writeFileSync(en, '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
      fs.writeFileSync(zh, '1\n00:00:00,000 --> 00:00:01,000\n你好\n');
      fs.writeFileSync(noise, '1\n00:00:00,000 --> 00:00:01,000\nNoise\n');
      try {
        const r = await win.evaluate(async (fp) => {
          const res = await window.englishmate.media.findSubtitle(fp);
          const none = await window.englishmate.media.findSubtitle('C:\\\\Windows\\\\not-a-video.srt');
          return { res, none };
        }, video);
        if (!r.res.ok) throw new Error('findSubtitle 失败: ' + JSON.stringify(r.res));
        const names = r.res.items.map((x) => x.name).sort();
        if (JSON.stringify(names) !== JSON.stringify(['sibling-probe.chs.srt', 'sibling-probe.en.srt'])) {
          throw new Error('匹配结果不对: ' + JSON.stringify(names));
        }
        if (r.res.items.some((x) => !path.isAbsolute(x.path))) throw new Error('字幕路径不是绝对路径');
        if (r.none.ok) throw new Error('非视频扩展名应被拒绝');
        return names;
      } finally {
        for (const f of [video, en, zh, noise]) fs.rmSync(f, { force: true });
      }
    });

    await check('窗口全屏 IPC（全屏播放用：setFullscreen / isFullscreen）', async () => {
      const r = await win.evaluate(async () => {
        const w = window.englishmate && window.englishmate.window;
        if (!w) return { error: '缺 window 桥' };
        const on = await w.setFullscreen(true);
        await new Promise((res) => setTimeout(res, 900));
        const stateOn = await w.isFullscreen();
        const off = await w.setFullscreen(false);
        await new Promise((res) => setTimeout(res, 900));
        const stateOff = await w.isFullscreen();
        return { on, stateOn, off, stateOff };
      });
      if (r.error) throw new Error(r.error);
      if (!r.on?.ok || !r.stateOn?.fullscreen) throw new Error('进入全屏失败: ' + JSON.stringify(r));
      if (!r.off?.ok || r.stateOff?.fullscreen) throw new Error('退出全屏失败: ' + JSON.stringify(r));
      return { fullscreen: Boolean(r.stateOn.fullscreen), restored: !r.stateOff.fullscreen };
    });

    await check('AI 字幕桥（ai.localStatus / ai.transcribe 错误路径 / ai.testCloud / ai.cancel）', async () => {
      const r = await win.evaluate(async () => {
        const ai = window.englishmate && window.englishmate.ai;
        if (!ai) return { error: '缺 ai 桥' };
        const keys = Object.keys(ai);
        const st = await ai.localStatus();
        const bad = await ai.transcribe({ route: 'nope', requestId: 'verify-bad' });
        const badCloud = await ai.testCloud({ baseUrl: 'not-a-url', apiKey: 'x', model: 'm' });
        const cancel = await ai.cancel('verify-not-running');
        return { keys, st, bad, badCloud, cancel };
      });
      if (r.error) throw new Error(r.error);
      for (const k of ['localStatus', 'installLocal', 'transcribe', 'testCloud', 'cancel', 'onProgress']) {
        if (!r.keys.includes(k)) throw new Error('ai 桥缺方法 ' + k);
      }
      if (!r.st || typeof r.st.installed !== 'boolean' || typeof r.st.engine !== 'boolean' || !r.st.models) {
        throw new Error('localStatus 结构异常: ' + JSON.stringify(r.st));
      }
      if (!r.bad || r.bad.ok !== false || !r.bad.error) throw new Error('非法 route 应返回错误: ' + JSON.stringify(r.bad));
      if (!r.badCloud || r.badCloud.ok !== false || !r.badCloud.error) {
        throw new Error('testCloud 非法地址应返回错误: ' + JSON.stringify(r.badCloud));
      }
      if (!r.cancel || typeof r.cancel.ok !== 'boolean') throw new Error('cancel 返回异常: ' + JSON.stringify(r.cancel));
      return {
        keys: r.keys,
        installed: Boolean(r.st.installed),
        engine: Boolean(r.st.engine),
        models: Object.keys(r.st.models || {}),
        badRejected: true,
        badCloudRejected: true,
      };
    });

    await check('首屏 + 刷新全程无控制台错误', async () => {
      if (consoleErrors.length) throw new Error(consoleErrors.slice(0, 3).join(' | '));
      await win.reload();
      await new Promise((r) => setTimeout(r, 2500));
      if (consoleErrors.length) throw new Error(consoleErrors.slice(0, 3).join(' | '));
      return 'clean';
    });

    await win.screenshot({ path: path.join(SHOTS, 'englishmate-updated.png'), fullPage: false });
    log('\n截图: ' + path.join(SHOTS, 'englishmate-updated.png'));
    log('\n✓ 桌面包验证全部通过');
  } finally {
    await app.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((e) => {
  console.error('\n✗ 验证失败: ' + e.message);
  process.exit(1);
});
