<p align="center">
  <img src="./.preview/logo.png" width="94" alt="林语" />
</p>

<h1 align="center">林语 · Linyu Desktop</h1>

<p align="center">支持自托管的开源即时通讯客户端，集成多窗口聊天、音视频通话、过往与云盘。</p>

<p align="center">
  <a href="./src-tauri/Cargo.toml"><img src="https://img.shields.io/badge/Tauri-2-16879D?logo=tauri&amp;logoColor=white" alt="Tauri 2" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Vue-3-298260?logo=vuedotjs&amp;logoColor=white" alt="Vue 3" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript 6" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/version-2.0.0-2582F5" alt="版本 2.0.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-516579" alt="Apache 2.0" /></a>
</p>

<p align="center">
  <a href="https://github.com/linyu-im/linyu-client/releases">下载桌面端</a> ·
  <a href="#项目预览">项目预览</a> ·
  <a href="#安装与运行">安装与运行</a> ·
  <a href="#连接自建服务">连接自建服务</a> ·
  <a href="#加入社区">加入社区</a> ·
  <a href="https://linyu.chat">官网</a>
</p>

## 项目预览

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.preview/chat-2.png" />
    <img src="./.preview/light-2.png" width="96%" alt="林语桌面端的会话列表、私聊消息和输入区" />
  </picture>
</p>
<p align="center">
  <a href="./.preview/light-2.png">浅色聊天界面</a> ·
  <a href="./.preview/chat-2.png">深色聊天界面</a>
</p>

在聊天记录中按类型查找群里发来的文件，或把群聊单独打开，边聊边在主窗口浏览云盘和好友动态。点击预览图可查看原图。

<p align="center">
  <a href="./.preview/moments.png"><img src="./.preview/moments.png" width="47%" alt="过往中的好友照片与动态" /></a>
  <a href="./.preview/application.png"><img src="./.preview/application.png" width="47%" alt="应用中心与插件列表" /></a>
</p>
<p align="center">过往 · 应用中心</p>

<details>
<summary>聊天、联系人、文件预览与通话 · 10 张</summary>

<p align="center">
  <a href="./.preview/chat-1.png"><img src="./.preview/chat-1.png" width="47%" alt="群聊与群资料侧栏" /></a>
  <a href="./.preview/chat-3.png"><img src="./.preview/chat-3.png" width="47%" alt="私聊会话与输入区" /></a>
</p>

<p align="center">
  <a href="./.preview/contacts.png"><img src="./.preview/contacts.png" width="47%" alt="深色模式下的好友资料" /></a>
  <a href="./.preview/light-3.png"><img src="./.preview/light-3.png" width="47%" alt="浅色模式下的好友资料" /></a>
</p>

<p align="center">
  <a href="./.preview/contacts-group.png"><img src="./.preview/contacts-group.png" width="47%" alt="群成员、群主与管理员" /></a>
  <a href="./.preview/moments-compose.png"><img src="./.preview/moments-compose.png" width="47%" alt="发布过往与添加图片" /></a>
</p>

<p align="center">
  <a href="./.preview/chat-history.png"><img src="./.preview/chat-history.png" width="38%" alt="独立聊天记录窗口" /></a>
  <a href="./.preview/cloud-drive-preview.png"><img src="./.preview/cloud-drive-preview.png" width="55%" alt="云盘文档预览" /></a>
</p>

<p align="center">
  <a href="./.preview/voice-call.png"><img src="./.preview/voice-call.png" width="26%" alt="语音通话" /></a>
  <a href="./.preview/video-call.png"><img src="./.preview/video-call.png" width="64%" alt="多人视频通话" /></a>
</p>

</details>

<details>
<summary>插件与 AI Work · 4 张</summary>

<p align="center">
  <a href="./.preview/application-plugin.png"><img src="./.preview/application-plugin.png" width="47%" alt="插件详情" /></a>
  <a href="./.preview/ai-work.png"><img src="./.preview/ai-work.png" width="47%" alt="AI Work 工作台" /></a>
</p>

<p align="center">
  <a href="./.preview/ai-work-chat.png"><img src="./.preview/ai-work-chat.png" width="47%" alt="工作助手对话" /></a>
  <a href="./.preview/ai-work-skills-market.png"><img src="./.preview/ai-work-skills-market.png" width="47%" alt="Skills 市场" /></a>
</p>

</details>

<details>
<summary>登录、注册与个性化设置 · 7 张</summary>

<p align="center">
  <a href="./.preview/login.png"><img src="./.preview/login.png" width="26%" alt="深色登录页" /></a>
  <a href="./.preview/register.png"><img src="./.preview/register.png" width="68%" alt="深色注册页" /></a>
</p>

<p align="center">
  <a href="./.preview/light-1.png"><img src="./.preview/light-1.png" width="26%" alt="浅色登录页" /></a>
  <a href="./.preview/light-5.png"><img src="./.preview/light-5.png" width="68%" alt="浅色注册页" /></a>
</p>

<p align="center">
  <a href="./.preview/light-4.png"><img src="./.preview/light-4.png" width="42%" alt="通用设置与字体大小" /></a>
  <a href="./.preview/emotion-settings.png"><img src="./.preview/emotion-settings.png" width="20%" alt="设置心情" /></a>
  <a href="./.preview/feedback.png"><img src="./.preview/feedback.png" width="30%" alt="意见反馈" /></a>
</p>

</details>

## 安装与运行

直接使用请先查看 [GitHub Releases](https://github.com/linyu-im/linyu-client/releases)。如果没有适合你系统的安装包，可以从源码构建。已有客户端的用户可直接[连接自建服务](#连接自建服务)。

### 从源码启动

建议使用 Node.js 22.12 及以上版本和 pnpm 9，安装 Rust 工具链及 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。本项目主要在 Windows 10 / 11 上验证，macOS 和 Linux 的兼容性请以实际构建结果为准。

```sh
git clone https://github.com/linyu-im/linyu-client.git
cd linyu-client
pnpm install --frozen-lockfile
pnpm tauri dev
```

最后一条命令会自动启动 Vite 并打开桌面窗口。只调整网页布局时，可单独使用 `pnpm dev`。验证托盘、截图、文件访问、插件或多窗口时，请使用完整的桌面应用。

### 连接自建服务

1. 准备一个能访问的[林语服务端](https://github.com/linyu-im/linyu-server#快速开始)。客户端默认连接 `https://api.linyu.chat`。
2. 在登录页点击右上角的齿轮，打开「网络设置」。在「服务地址」填写服务根地址，例如同一台电脑上的 `http://127.0.0.1:9088`，或自建域名 `https://im.example.org`。**地址末尾不要加 `/api`。**
3. 点击「确定」，用这台服务器上的账号登录。要在手机和电脑上互发消息，两端需连接同一套服务。手机上请填写它能访问的服务域名。

例如，填写 `https://im.example.org` 后，客户端会通过 `https://im.example.org/api` 调用接口，并连接 `wss://im.example.org/api/ws`。清空自定义地址并保存即可恢复默认服务。详见[网络配置](./src/constants/network.ts)。

| 现象 | 优先检查 |
| --- | --- |
| 登录提示网络错误 | 在服务端按[连通性检查](https://github.com/linyu-im/linyu-server#验证服务)确认网关能响应，再核对客户端的域名、端口和协议 |
| 可以登录，新消息要刷新才出现 | 检查反向代理是否支持 `/api/ws` 的 WebSocket 升级 |
| 文字正常，头像或附件打不开 | 检查服务端返回的文件地址能否从客户端所在的网络访问 |
| 能发消息，无法通话 | 检查服务端的 LiveKit 配置、媒体服务连通性及本机麦克风和摄像头权限 |

## 功能特性

| 场景 | 支持的操作 |
| --- | --- |
| 消息与会话 | 私聊、群聊、独立会话窗口、@ 提醒、引用、转发、搜索和定位历史消息 |
| 通讯录与群管理 | 好友申请、备注和标签、群成员与管理员、群转让、群公告 |
| 音视频 | 语音通话与视频通话，需服务端配置 LiveKit |
| 过往与云盘 | 发布图文动态、点赞和评论，管理文件、查看传输进度和预览文档 |
| 应用中心与 AI Work | 安装和管理插件，使用工作助手、Skills 市场和本地操作确认 |
| 账号与桌面设置 | 登录历史、会话锁定、截图标注、托盘提醒、快捷键、心情、主题与中英文切换 |

## 开发与测试

前端使用 Vue 3、TypeScript、Vite、Pinia、Naive UI 和 UnoCSS。桌面窗口与原生能力由 Tauri 2 和 Rust 提供。常用脚本见 [package.json](./package.json)，窗口与构建配置见 [tauri.conf.json](./src-tauri/tauri.conf.json)。

| 命令 | 用途 |
| --- | --- |
| `pnpm test` | 运行[桌面端自动化测试](./tests/)，覆盖聊天状态与消息同步等场景 |
| `pnpm check` | 执行 Biome 检查与 Vue 类型检查 |
| `pnpm build` | 检查类型并生成前端资源 |
| `pnpm tauri build` | 构建当前平台的桌面应用，自动执行前端构建 |

## 相关仓库

| 项目 | 用途 |
| --- | --- |
| [linyu-server](https://github.com/linyu-im/linyu-server) | 部署账号、消息、云盘与通话服务 |
| [移动端开发指南](https://linyu.chat/docs/mobile-development) | 使用 Flutter 运行 Android 和 iOS 客户端 |
| [linyu-plug-in](https://github.com/linyu-im/linyu-plug-in) | 开发与接入桌面插件 |

## 参与贡献

欢迎在 [Issues](https://github.com/linyu-im/linyu-client/issues) 反馈问题。请附上操作系统、客户端版本、复现步骤与预期结果。提交 Pull Request 时，请说明改动范围和实际运行过的检查。带有隐私信息的截图请先脱敏。

## 加入社区

<p align="center">
  <img src="./.preview/community-wechat.jpg" width="28%" alt="林语官方微信群二维码" />
  <img src="./.preview/community-qq.jpg" width="22%" alt="林语官方 QQ 群二维码" />
</p>

左侧为微信交流群，右侧为 QQ 群 **729158695**。如果微信群二维码已过期，请通过 QQ 群或 [Issues](https://github.com/linyu-im/linyu-client/issues) 获取新的入群方式。

---

## 开源说明

林语桌面客户端采用 [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)。在遵守许可条款的前提下，你可以使用、修改、分发项目代码，也可以将其用于商业项目。完整条款见 [LICENSE](./LICENSE)。

分发源码或安装包时，请随附许可证副本，在修改过的文件中显著标明改动，并按协议要求保留相关版权、专利、商标和署名声明。如原作品带有 `NOTICE` 文件，请保留其中适用的署名信息。

第三方依赖、插件、字体、图片和音频适用各自的许可。除说明项目来源等协议允许的情形外，代码许可不授予使用林语商标的权利。

---

## 免责声明

> [!CAUTION]
> 请仅在获得授权的范围内使用林语。请勿擅自访问他人账号、截取聊天内容、录制通话或传播私人文件。

### 1. 基本声明

林语桌面客户端按「现状」提供。除适用法律另有要求或双方另有书面约定外，林语团队及贡献者不作明示或默示的保证。

### 2. 使用风险

消息同步、文件传输、系统提醒和通话质量会受到网络、设备权限与服务端配置的影响。安装插件或允许 AI 助手操作文件前，请先核对来源、授权范围和目标路径。

### 3. 责任限制

在适用法律允许的范围内，除另有书面约定外，林语团队及贡献者不对因使用或无法使用本软件造成的数据丢失、服务中断、业务损失或其他损害承担责任。具体范围见 [LICENSE 第 7、8 条](./LICENSE)。

### 4. 用户与运营者义务

使用、修改和分发本软件时，请遵守适用法律法规，尊重他人的隐私和知识产权。发布衍生客户端时，请向用户说明实际运营者、连接的服务、所需权限及个人信息的处理方式。

### 5. 项目维护

林语团队可能更新功能、调整兼容范围或停止维护某个版本。使用自建服务时，请在升级前确认客户端、插件和服务端版本兼容。

### 6. 开源贡献

提交代码、文档或素材前，请确认你有权提供这些内容。请勿在公开的 Issue、日志、截图或测试数据中包含个人信息、登录凭据或私密通信内容。

### 7. 其他

本说明不改变 [Apache License 2.0](./LICENSE) 授予的权利或规定的义务。依法不能免除的责任仍由相关方承担。如本声明中的个别条款无效，其余条款在法律允许的范围内继续适用。
