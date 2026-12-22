/** 通用小组件：页面骨架、标签、进度条、空状态、分段控件、提示条 */
import type { ReactNode } from 'react';

/** 页面容器：统一最大宽度、留白与进入动画 */
export function Page({
  children,
  narrow = false,
  className = '',
}: {
  children: ReactNode;
  narrow?: boolean;
  className?: string;
}) {
  return (
    <div className={`tf-page${narrow ? ' tf-page-narrow' : ''}${className ? ` ${className}` : ''}`}>
      {children}
    </div>
  );
}

/**
 * 页头：标题 + 摘要靠左，动作成组靠右。
 * 每个页面都用它，按钮的位置与主次顺序才一致：主按钮放最右。
 */
export function PageHeader({
  title,
  subtitle,
  actions,
  icon,
  meta,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  icon?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <header className="tf-page-head">
      <div className="tf-page-head-main">
        <h1 className="tf-page-title inline-flex items-center gap-2">
          {icon}
          {title}
        </h1>
        {subtitle && <p className="tf-page-sub">{subtitle}</p>}
        {meta && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">{meta}</div>}
      </div>
      {actions && <div className="tf-page-actions">{actions}</div>}
    </header>
  );
}

export function Chip({
  children,
  tone = 'default',
}: {
  children: ReactNode;
  tone?: 'default' | 'accent' | 'correct' | 'error' | 'warn';
}) {
  const toneCls =
    tone === 'accent'
      ? ' tf-chip-accent'
      : tone === 'correct'
        ? ' tf-chip-correct'
        : tone === 'error'
          ? ' tf-chip-error'
          : tone === 'warn'
            ? ' tf-chip-warn'
            : '';
  return <span className={`tf-chip${toneCls}`}>{children}</span>;
}

/** 提示条：info / warn / error / ok 四种语气 */
export function Notice({
  tone = 'info',
  children,
  action,
  className = '',
}: {
  tone?: 'info' | 'warn' | 'error' | 'ok';
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`tf-notice tf-notice-${tone}${className ? ` ${className}` : ''}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <div className="min-w-0 flex-1">{children}</div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** 带标题的卡片 */
export function SectionCard({
  title,
  sub,
  actions,
  children,
  className = '',
  bodyClassName = 'p-4',
}: {
  title?: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={`tf-card overflow-hidden${className ? ` ${className}` : ''}`}>
      {(title || actions) && (
        <div className="tf-card-head">
          <div className="min-w-0">
            {title && <div className="tf-card-title">{title}</div>}
            {sub && <div className="tf-card-sub mt-0.5">{sub}</div>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </div>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

export function Progress({ value, className = '' }: { value: number; className?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      className={`h-1.5 w-full overflow-hidden rounded-full bg-surface2 ${className}`}
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full rounded-full bg-accentSolid transition-[width] duration-300"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  hint,
  action,
}: {
  icon?: ReactNode;
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2.5 px-6 py-14 text-center">
      {icon && (
        <div className="mb-1 flex h-12 w-12 items-center justify-center rounded-xl bg-surface2 text-muted">
          {icon}
        </div>
      )}
      <div className="text-[15px] font-semibold text-ink">{title}</div>
      {hint && <div className="max-w-md text-[13px] leading-relaxed text-muted">{hint}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  ariaLabel,
}: {
  options: { value: T; label: string; hint?: string }[];
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  ariaLabel?: string;
}) {
  return (
    <div
      className="inline-flex flex-wrap gap-0.5 rounded-[10px] border border-line bg-surface2 p-1"
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(o.value)}
            title={o.hint}
            className={`rounded-[7px] font-medium transition-colors ${
              size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-1.5 text-[13px]'
            } ${
              active
                ? 'bg-accentSolid font-semibold text-white shadow-sm'
                : 'text-muted hover:bg-surface hover:text-ink'
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function StatBlock({
  label,
  value,
  unit,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  hint?: string;
  tone?: 'accent' | 'error' | 'correct';
}) {
  return (
    <div className="tf-card px-4 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</div>
      <div className="mt-1 flex items-baseline gap-1">
        <span
          className={`tf-mono text-[26px] font-semibold leading-none tabular-nums ${
            tone === 'accent' ? 'text-accent' : tone === 'error' ? 'text-error' : tone === 'correct' ? 'text-correct' : 'text-ink'
          }`}
        >
          {value}
        </span>
        {unit && <span className="text-xs text-muted">{unit}</span>}
      </div>
      {hint && <div className="mt-1.5 text-[11px] text-muted">{hint}</div>}
    </div>
  );
}

/** 骨架屏，加载词库时用 */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-surface2 ${className}`} />;
}
