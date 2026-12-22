/** @type {import('tailwindcss').Config} */

/**
 * 关键：颜色用 `rgb(var(--x) / <alpha-value>)` 而不是 `var(--x)`。
 *
 * Tailwind 的透明度修饰符（bg-accent/10）是通过把 `<alpha-value>` 替换成通道值实现的。
 * 如果这里写成 `var(--tf-accent)`，Tailwind 无法拆出通道，`bg-accent/10` 这类类名
 * 会被**静默丢弃**——样式不生效但不报错，非常难查。
 * 因此 CSS 变量里存的是 "88 166 255" 这样的通道值，不是 #58a6ff。
 */
const channel = (name) => `rgb(var(${name}) / <alpha-value>)`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: channel('--tf-bg'),
        surface: channel('--tf-surface'),
        surface2: channel('--tf-surface-2'),
        line: channel('--tf-border'),
        lineStrong: channel('--tf-border-strong'),
        ink: channel('--tf-text'),
        muted: channel('--tf-muted'),
        faint: channel('--tf-faint'),
        accent: channel('--tf-accent'),
        accentSolid: channel('--tf-accent-solid'),
        accentHover: channel('--tf-accent-hover'),
        accentSoft: channel('--tf-accent-soft'),
        correct: channel('--tf-correct'),
        correctSoft: channel('--tf-correct-soft'),
        error: channel('--tf-error'),
        errorSoft: channel('--tf-error-soft'),
        warn: channel('--tf-warn'),
        warnSoft: channel('--tf-warn-soft'),
        pending: channel('--tf-pending'),
      },
      fontFamily: {
        mono: [
          'ui-monospace',
          'SF Mono',
          'Cascadia Code',
          'JetBrains Mono',
          'Consolas',
          'monospace',
        ],
      },
    },
  },
  plugins: [],
};
