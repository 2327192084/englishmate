# EnglishMate · 打字即学习

> 把背单词、练打字和磨语感合成一件事的开源英语学习应用。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6.svg)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-18-61dafb.svg)](https://react.dev/)

**免费 · 无广告 · 无内购 · 数据本地优先**

## 项目介绍

EnglishMate 通过“看拼写、听发音、敲键盘”的方式练习英语词汇。应用提供四种练习模式、分组循环流程和 FSRS 间隔复习，并支持文章、例句、错词本与学习统计。

- 逐字符校验，错误原地纠正，避免把错拼练成肌肉记忆
- Enter 提交下一个词，Space 可正常输入多词拼写中的空格
- 支持 Web 和 Windows 桌面版
- 无需账号，学习数据保存在本机

## 主要功能

| 模块 | 能力 |
| --- | --- |
| 四种练习模式 | 跟打、听写、默写、四选一辨认 |
| 分组循环 | 跟打 → 默写 → 听写，逐层减少提示 |
| 间隔复习 | FSRS-4.5 安排复习与错词重练 |
| 文章练习 | 逐句跟打、听写、中英对照、点词查释义 |
| 句子练习 | 整句输入、完形填空、窄式精听 |
| 看剧学习（原声媒体） | 导入本地视频 / **音频**（mp4/webm/mov/mkv/avi/ts/flv、mp3/m4a/aac/wav/flac/ogg）+ SRT/VTT/ASS 字幕（支持双语），并可**订阅播客 RSS** 在线播放；逐句跳转/单句循环/倍速/点词查义，记住每集进度；支持常见格式自动适配播放与内嵌字幕轨提取双语字幕；**字幕显示在视频画面内部**（可直接点词查释义、收藏这句、校准时间），支持**全屏播放**（桌面端窗口全屏 + 舞台铺满）；**在线获取文字稿 / 字幕**（从单集网页或 RSS 的 podcast:transcript 抓取，或粘贴文字稿 / 上传字幕文件，无时间轴时按词数估算）；**AI 生成字幕**（无需手动找文字稿：桌面端可直接让 AI 听写音频生成带时间戳字幕，支持云端 OpenAI 兼容 Whisper 接口或本机离线 whisper.cpp 模型，自动下载引擎与模型）；**字幕时间校准**（逐句修改起止时间，可导出 .srt）；**影子跟读六步法**（盲听 → 逐句精听 → 影子跟读 → 盲跟 → 复述 → 隔天复习，自动计循环次数）、**留白跟读**（句末停顿几秒再播放下一句）、**跟读录音对比**（录下自己的声音与原声对照）；生词进自定义词库「看剧生词」（接入 FSRS），好句收藏进「看剧收藏」文章 |
| 内置词库 | 16 个词库，覆盖中小学、考试、程序员和医学等场景 |
| 学习记录 | 错词本、收藏、已掌握、WPM、正确率和学习热力图 |
| 本地数据 | IndexedDB 存储，支持 JSON 导入与导出 |
| 个性化 | 深浅主题、发音口音与语速、键盘音效、自定义快捷键 |

## 快速开始

需要 Node.js 18+。

```bash
git clone https://github.com/2327192084/englishmate.git
cd englishmate
npm install
npm run dev
```

开发服务器默认运行在 `http://localhost:5173`。

常用命令：

```bash
npm run build        # 类型检查 + 生产构建
npm run preview      # 预览生产构建
npm run test         # 单元、集成和渲染测试
npm run typecheck    # TypeScript 类型检查
npm run verify       # 校验词库与文章数据
npm run fetch:ffmpeg # 开发环境下载 ffmpeg/ffprobe（看剧转码与内嵌字幕提取用）
```

## Windows 桌面版

可以从 [Releases](https://github.com/2327192084/englishmate/releases/latest) 下载安装包。

桌面版使用 Electron，页面通过 `app://englishmate/` 加载，以保证 IndexedDB 等本地存储正常工作。安装包使用 Inno Setup 构建，采用每用户安装，不删除用户学习数据。安装包自带 `resources/ffmpeg/`（FFmpeg/FFprobe，GPL-3.0，见 [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md)），用于视频多格式转码与内嵌字幕提取；看剧学习支持把视频 / 音频 / 字幕文件直接拖入导入，没有字幕也可以先导入、之后随时提取内嵌字幕、添加字幕文件、从在线文字稿抓取/粘贴文字稿或自动匹配同目录同名字幕；播客 RSS 订阅与在线音频/视频经 `app://englishmate/__remote__/` 同源代理播放（支持 Range 拖动）；在线文字稿/字幕由主进程抓取网页（绕过跨域），字幕时间轴可逐句校准并导出 .srt；AI 字幕由主进程调用云端 OpenAI 兼容语音转写接口（`POST /audio/transcriptions`，Key 只保存在本机）或本机 whisper.cpp（引擎与模型首次使用时从镜像源下载到应用数据目录，解压仅取 exe/dll，不上传音频到任何第三方服务器），生成带时间戳的字幕后可直接在字幕列表中校准；视频/音频文件本身不会复制进应用或数据库，只记住路径、字幕文本与播放进度，转码副本放在缓存目录可随时清空。跟读录音只保存在当前会话内存中用于与原声对比，不写入数据库。

本地构建桌面版：

```bash
npm run fetch:ffmpeg    # 先把 ffmpeg/ffprobe 下载到 vendor/ffmpeg
npm run build:desktop   # 以相对 base 构建前端 dist（再把 dist 与 main.cjs、preload.cjs、media-tools.cjs、ai-tools.cjs、vendor/ffmpeg 同步到 release/EnglishMate）
"%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" packaging\englishmate.iss
```

安装包输出到 `release/installer/EnglishMate-Setup-0.4.2.exe`。

## 技术栈

| 层次 | 选型 |
| --- | --- |
| 前端 | React 18、TypeScript 5.7、Vite 6 |
| 桌面端 | Electron 43 |
| 状态管理 | Zustand 5 |
| 本地存储 | IndexedDB、Dexie 4 |
| 样式 | Tailwind CSS 3 |
| 复习算法 | FSRS-4.5 |
| 发音与音效 | Web Speech API、Web Audio API |
| Windows 安装包 | Inno Setup 6 |

## 目录结构

```text
src/
├── components/   UI 组件
├── pages/        页面
├── store/        练习与设置状态
├── services/     学习记录写入
├── db/           IndexedDB 表结构与导入导出
├── data/         词库、文章和出题策略
└── lib/          打字、复习、统计等纯逻辑

electron/         Electron 主进程与预加载脚本
public/dicts/     内置词库数据
packaging/        Windows 安装包脚本
```

## 数据与隐私

- 所有学习数据保存在本机，不上传服务器。
- 没有账号系统、埋点或第三方统计。
- 可在设置页导出 JSON 备份、导入恢复或清空数据。
- 清理浏览器数据会丢失记录，建议定期导出备份。

## 许可

代码采用 [MIT](./LICENSE)。桌面版另单独分发 FFmpeg / FFprobe（GPL-3.0），详见 [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md)。

数据来源与许可：

| 数据 | 来源 | 许可 |
| --- | --- | --- |
| 词表 | [Qwerty Learner](https://github.com/RealKai42/qwerty-learner) | MIT |
| 词性释义 | [ECDICT](https://github.com/skywind3000/ECDICT) | MIT |
| 英中例句 | [Tatoeba](https://tatoeba.org) | CC-BY 2.0 FR（需署名） |

应用“设置 → 关于 → 数据来源”中已标注以上来源。
