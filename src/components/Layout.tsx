/** 应用外壳：左侧分组导航（宽屏）/ 底部标签栏（窄屏） */
import { NavLink, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import {
  IconBook,
  IconChart,
  IconFlame,
  IconKeyboard,
  IconSettings,
  IconTrophy,
  IconMoon,
  IconSun,
  IconPlay,
} from './Icons';
import { useSettings } from '@/store/settings';

type NavItem = { to: string; label: string; icon: typeof IconBook; exact?: boolean };

const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: '学习',
    items: [
      { to: '/', label: '练习', icon: IconKeyboard, exact: true },
      { to: '/words', label: '词库', icon: IconBook },
      { to: '/review', label: '复习', icon: IconFlame },
      { to: '/articles', label: '文章', icon: IconBook },
      { to: '/sentences', label: '句子', icon: IconChart },
      { to: '/media', label: '看剧', icon: IconPlay },
    ],
  },
  {
    title: '记录',
    items: [
      { to: '/stats', label: '数据', icon: IconChart },
      { to: '/achievements', label: '成就', icon: IconTrophy },
    ],
  },
];

/** 移动端底栏只展示学习类 + 数据：中文 2 字标签在 320px 下仍放得下 */
const MOBILE_NAV: NavItem[] = [...NAV_GROUPS[0].items, { to: '/stats', label: '数据', icon: IconChart }];

export function Layout({ children }: { children: ReactNode }) {
  const { settings, update } = useSettings();
  const loc = useLocation();
  const isPractice = loc.pathname.startsWith('/practice');
  const isDark = settings.theme !== 'light';

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg md:flex-row">
      {/*
        侧边栏固定在视口内，只有 <main> 自己滚动。
        - 容器 h-full + overflow-hidden：锁住整页高度，不让 body 产生滚动条
        - aside 用 sticky top-0 h-screen：内容再长也停在原位
        - main 用 overflow-y-auto：滚动只发生在右侧内容区
      */}
      <aside className="hidden w-[216px] shrink-0 flex-col border-r border-line bg-surface md:sticky md:top-0 md:flex md:h-screen">
        <div className="flex items-center gap-2.5 px-4 pb-3 pt-4">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-accent/15 text-accent">
            <IconKeyboard width={17} height={17} />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold leading-tight tracking-tight text-ink">
              EnglishMate
            </div>
            <div className="mt-0.5 truncate text-[11px] leading-tight text-faint">打字即学习</div>
          </div>
        </div>

        <nav className="flex flex-1 flex-col overflow-y-auto px-3 pb-3">
          {NAV_GROUPS.map((group) => (
            <div key={group.title} className="mt-4 first:mt-2">
              <div className="px-2.5 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">
                {group.title}
              </div>
              <div className="flex flex-col gap-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink key={item.to} to={item.to} end={item.exact} className="tf-nav-item">
                      <Icon width={16} height={16} aria-hidden="true" />
                      {item.label}
                    </NavLink>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="flex flex-col gap-0.5 border-t border-line px-3 py-3">
          <button
            type="button"
            onClick={() => void update({ theme: isDark ? 'light' : 'dark' })}
            className="tf-nav-item w-full text-left"
          >
            {isDark ? (
              <IconSun width={16} height={16} aria-hidden="true" />
            ) : (
              <IconMoon width={16} height={16} aria-hidden="true" />
            )}
            {isDark ? '浅色' : '深色'}
          </button>
          <NavLink to="/settings" className="tf-nav-item">
            <IconSettings width={16} height={16} aria-hidden="true" />
            设置
          </NavLink>
        </div>
      </aside>

      {/* 移动端顶栏 */}
      <header className="flex items-center justify-between border-b border-line bg-surface px-4 py-2.5 md:hidden">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <IconKeyboard width={15} height={15} />
          </div>
          <span className="text-sm font-semibold tracking-tight text-ink">EnglishMate</span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => void update({ theme: isDark ? 'light' : 'dark' })}
            className="rounded-lg p-2 text-muted hover:bg-surface2 hover:text-ink"
            aria-label="切换主题"
          >
            {isDark ? (
              <IconSun width={16} height={16} />
            ) : (
              <IconMoon width={16} height={16} />
            )}
          </button>
          <NavLink
            to="/settings"
            className="rounded-lg p-2 text-muted hover:bg-surface2 hover:text-ink"
            aria-label="设置"
          >
            <IconSettings width={16} height={16} />
          </NavLink>
        </div>
      </header>

      <main className={`min-w-0 flex-1 overflow-y-auto ${isPractice ? '' : 'pb-16 md:pb-0'}`}>
        {children}
      </main>

      {/* 移动端底部导航 */}
      {!isPractice && (
        <nav className="fixed inset-x-0 bottom-0 z-20 flex border-t border-line bg-surface md:hidden">
          {MOBILE_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.exact}
                className={({ isActive }) =>
                  `relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[10px] ${
                    isActive ? 'font-semibold text-accent' : 'text-muted'
                  }`
                }
              >
                {({ isActive }) => (
                  <>
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute top-0 h-[2px] w-6 rounded-b bg-accent"
                      />
                    )}
                    <Icon width={18} height={18} aria-hidden="true" />
                    {item.label}
                  </>
                )}
              </NavLink>
            );
          })}
        </nav>
      )}
    </div>
  );
}
