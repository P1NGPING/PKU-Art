# PKU Art

这个 fork 保留了 Arthals 为教学网、选课网等北大网站设计的界面样式和深色模式，主要改进了录播的保存格式和批量下载体验。[上游项目](https://github.com/zhuozhiyongde/PKU-Art)

**[安装此 fork 的用户脚本](https://raw.githubusercontent.com/P1NGPING/PKU-Art/main/release/PKU-Art.user.js)** · [查看更新记录](CHANGELOG.md)

![PKU Art 项目封面](README.assets/cover.jpg)

## 这个 fork 改了什么

- **加密录播直接保存为 MP4。** 对教学网的 HLS 录播，脚本在浏览器内逐段下载、解密，再将原有音视频封装为 MP4。整个过程无需转码，也无需安装 FFmpeg。
- **在课程目录里批量下载。** 打开一门课的「课堂实录」，点击某条录播旁的「下载」，或勾选多条后点击「下载选中」。可以控制批量下载的下载进度。

下载期间请保持课程目录页面打开。

## 安装与更新

1. 在 Chrome、Edge、Arc 或 Safari 中安装 [Tampermonkey](https://www.tampermonkey.net/)，并允许扩展在教学网运行。Chromium 浏览器若提示缺少脚本权限，请在扩展详情中打开「允许运行用户脚本」。
2. 打开[此 fork 的安装链接](https://raw.githubusercontent.com/P1NGPING/PKU-Art/main/release/PKU-Art.user.js)，在 Tampermonkey 页面确认安装。如果之前装过上游版，请核对确认页上的版本号。
3. 刷新教学网，进入课程的「课堂实录」。若浏览器询问是否允许下载多个文件，选择允许即可继续批量保存。

此 fork 的发布脚本默认关闭自动更新。要升级，请重新打开上面的安装链接并确认版本。Safari 也可以用 Userscripts 安装，但普通 MP4 的自动重命名等功能依赖 Tampermonkey 提供的接口。

## 本地开发

在仓库根目录运行 `bun install` 安装依赖，运行 `bun run dev` 启动 Vite 开发服务。使用 `bun run build` 构建用户脚本，产物位于 `dist/pku-art.user.js`。

运行 `bun run test` 检查录播下载和 MP4 封装逻辑。音视频集成测试需要在系统 PATH 中提供 `ffmpeg` 和 `ffprobe`。

## 致谢与许可证

PKU Art 的原始设计、页面样式和脚本由 Arthals 开发。本仓库基于上游项目继续维护录播下载功能，沿用 [GPL-3.0 许可证](LICENSE)。
