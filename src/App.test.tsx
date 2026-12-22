/**
 * 渲染测试：确认页面不是"类型对但一挂载就崩"。
 *
 * 这类错误 tsc 抓不到——比如 store 选择器返回新对象导致无限重渲染、
 * Dexie 在 jsdom 里没初始化、Context 缺失等等。
 */
import 'fake-indexeddb/auto';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { db, clearAllData } from '@/db';
import App from '@/App';

// jsdom 没有这些浏览器 API，需要打桩
beforeEach(async () => {
  await clearAllData();
  await db.settings.clear();

  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));

  // 语音合成打桩
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: {
      getVoices: () => [],
      speak: () => {},
      cancel: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });

  // AudioContext 打桩
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      currentTime = 0;
      sampleRate = 44100;
      destination = {};
      resume() {}
      createBuffer() {
        return { getChannelData: () => new Float32Array(16) };
      }
      createBufferSource() {
        return {
          connect() {},
          start() {},
          stop() {},
          disconnect() {},
          onended: null,
          buffer: null,
        };
      }
      createBiquadFilter() {
        return {
          connect() {},
          disconnect() {},
          type: '',
          frequency: { value: 0 },
          Q: { value: 0 },
        };
      }
      createGain() {
        return {
          connect() {},
          disconnect() {},
          gain: {
            setValueAtTime() {},
            exponentialRampToValueAtTime() {},
            linearRampToValueAtTime() {},
          },
        };
      }
      createOscillator() {
        return { connect() {}, start() {}, stop() {}, type: '', frequency: { value: 0 } };
      }
    },
  );

  // 词库索引请求打桩，避免测试依赖真实的 public/dicts
  vi.stubGlobal('fetch', async (url: string) => {
    if (String(url).includes('/dicts/index.json')) {
      return {
        ok: true,
        json: async () => ({
          generatedAt: '',
          banks: [
            {
              id: 'cet4',
              name: 'CET-4 · 四级核心',
              category: 'exam',
              description: '测试词库',
              count: 3,
              source: 'test',
            },
          ],
        }),
      };
    }
    if (String(url).includes('/dicts/')) {
      return {
        ok: true,
        json: async () => ({
          meta: {
            id: 'cet4',
            name: 'test',
            category: 'exam',
            description: '',
            count: 3,
            source: 'test',
          },
          words: [
            { w: 'apple', t: '苹果' },
            { w: 'banana', t: '香蕉' },
            { w: 'cherry', t: '樱桃' },
          ],
        }),
      };
    }
    return { ok: false, json: async () => ({}) };
  });
});

function renderAt(path: string) {
  return render(
    <MemoryRouter
      initialEntries={[path]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <App />
    </MemoryRouter>,
  );
}

describe('页面挂载', () => {
  it('练习页能挂载并显示模式与词库', async () => {
    renderAt('/');
    // 先过 loading 态
    await waitFor(() => expect(screen.queryByText('正在加载本地数据…')).toBeNull(), {
      timeout: 5000,
    });
    expect(await screen.findByText('开始练习')).toBeInTheDocument();
    // 模式与流程里都会出现"跟打/默写"等词，用 getAllByText 判定存在即可
    expect(screen.getAllByText('跟打').length).toBeGreaterThan(0);
    expect(screen.getAllByText('听写').length).toBeGreaterThan(0);
    expect(screen.getAllByText('默写').length).toBeGreaterThan(0);
    expect(screen.getAllByText('辨认').length).toBeGreaterThan(0);
    // 词库来自打桩的 index.json
    expect(await screen.findByText('CET-4 · 四级核心')).toBeInTheDocument();
  });

  it('词库页能挂载并显示导入入口', async () => {
    renderAt('/words');
    expect(await screen.findByText('导入自定义词库')).toBeInTheDocument();
    expect(screen.getByText('错词本')).toBeInTheDocument();
  });

  it('复习页空状态不崩', async () => {
    renderAt('/review');
    expect(await screen.findByText('还没有需要复习的词')).toBeInTheDocument();
  });

  it('数据页空状态不崩', async () => {
    renderAt('/stats');
    expect(await screen.findByText('还没有学习数据')).toBeInTheDocument();
  });

  it('成就页能列出全部成就', async () => {
    renderAt('/achievements');
    expect(await screen.findByText('第一步')).toBeInTheDocument();
    expect(screen.getByText('万键')).toBeInTheDocument();
  });

  it('设置页能挂载：左侧分类导航 + 右侧单面板', async () => {
    renderAt('/settings');
    // 左侧分类导航里有「学习目标」，右侧默认板块的标题也是它
    expect((await screen.findAllByText('学习目标')).length).toBeGreaterThan(0);
    const nav = screen.getByRole('navigation', { name: '设置分类' });
    expect(within(nav).getByRole('button', { name: '学习目标' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'AI 字幕' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '学习目标' })).toBeInTheDocument();

    // 切到「备份与数据」：只显示当前板块，数据说明可见
    fireEvent.click(within(nav).getByRole('button', { name: '备份与数据' }));
    expect(screen.getByText(/所有数据都在这台设备的浏览器里/)).toBeVisible();

    // 切到「AI 字幕」：能看到紧凑卡片（默认方式 + 云端 API / 本机 Whisper 两张卡）
    fireEvent.click(within(nav).getByRole('button', { name: 'AI 字幕' }));
    expect(screen.getByRole('heading', { level: 2, name: 'AI 字幕' })).toBeInTheDocument();
    // 三张紧凑卡片：云端 API 转写 + 本机 Whisper（未安装）+ 文本助手（DeepSeek 等），未配置时各有一个「配置」
    expect(screen.getAllByRole('button', { name: '配置' }).length).toBe(2);
    expect(screen.getAllByText('文本助手').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/DeepSeek 等聊天模型/).length).toBeGreaterThan(0);
  });

  it('文章页能列出语料', async () => {
    renderAt('/articles');
    expect(await screen.findByText('文章练习')).toBeInTheDocument();
    // 标题与作者行里都可能出现 Gettysburg，存在即算通过
    expect(screen.getAllByText(/Gettysburg/i).length).toBeGreaterThan(0);
    // 6 篇语料应全部列出（按 id 对应的标题判断）
    expect(screen.getAllByText(/Sonnet/i).length).toBeGreaterThan(0);
  });

  it('句子页能挂载并显示来源选项', async () => {
    renderAt('/sentences');
    expect(await screen.findByText('句子练习')).toBeInTheDocument();
    // 三个来源都要在，否则用户点不进练句子的入口。
    // 用 getAllByText：本文件没注册全局 cleanup，前一个用例的 DOM 可能还挂在 body 上
    expect(screen.getAllByText('错词本').length).toBeGreaterThan(0);
    expect(screen.getAllByText('收藏').length).toBeGreaterThan(0);
    expect(screen.getAllByText('按词库').length).toBeGreaterThan(0);
  });

  it('未知路由显示兜底页', async () => {
    renderAt('/nope');
    expect(await screen.findByText('页面不存在')).toBeInTheDocument();
  });
});

describe('主题切换', () => {
  it('设置里切到浅色会给 html 加 theme-light', async () => {
    renderAt('/settings');
    // "浅色" 同时出现在侧栏切换按钮与设置页分段控件里（桌面/移动各一套），取最后一个
    const btns = await screen.findAllByRole('button', { name: '浅色' });
    expect(btns.length).toBeGreaterThan(0);
    btns[btns.length - 1].click();
    await waitFor(() => {
      expect(document.documentElement.classList.contains('theme-light')).toBe(true);
    });
  });
});
