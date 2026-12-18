# 第三方组件与许可说明（Third-Party Notices）

EnglishMate 自身代码采用 [MIT](./LICENSE)。Windows 桌面版安装包另**单独分发**下列可执行文件，
它们以独立进程（子进程）方式被调用，不属于本仓库源码，也不改变本仓库代码的 MIT 许可。

## FFmpeg / FFprobe（GPL-3.0）

桌面版为进一步支持常见视频格式播放与内嵌字幕提取，随包分发以下两个未修改的官方/第三方构建：

| 文件 | 版本 | 构建来源 | 许可 |
| --- | --- | --- | --- |
| `resources/ffmpeg/ffmpeg.exe` | FFmpeg 6.1.1 essentials build | [gyan.dev](https://www.gyan.dev/ffmpeg/builds/)（Windows 构建） | GPL-3.0（构建参数含 `--enable-gpl --enable-version3`，含 libx264 等 GPL 组件） |
| `resources/ffmpeg/ffprobe.exe` | FFprobe 4.0.2 | [ffprobe-static 3.1.0](https://www.npmjs.com/package/ffprobe-static)（win32/x64 构建，源码来自 FFmpeg） | GPL-3.0 |

- FFmpeg 项目主页与源码：<https://ffmpeg.org/>（<https://github.com/FFmpeg/FFmpeg>）；与 6.1.1 对应的源码可从
  <https://ffmpeg.org/releases/> 获取。
- GPL-3.0 许可全文：<https://www.gnu.org/licenses/gpl-3.0.html>（安装包内随 `LICENSE` 之外的分发物由 FFmpeg
  项目自行声明；如需完整 GPL 文本可访问上述链接）。
- 开发环境不随仓库提交这两个二进制，`vendor/` 已加入 `.gitignore`；开发者请自行运行
  `npm run fetch:ffmpeg` 获取，卸载/不使用桌面版时直接删除 `resources/ffmpeg/` 即可。
- 若不需要多格式转码与内嵌字幕提取，删除 `resources/ffmpeg/` 后应用仍可正常使用：只能直接播放
  Chromium 原生支持的视频（mp4/webm 的 H.264/AAC 等），并只能使用外部字幕文件。

## 其他数据来源

词表、释义、例句等数据来源见 [README](./README.md) 的「许可」一节与应用内「设置 → 关于 → 数据来源」。
