# JARVIS Assistant

JARVIS 是一套可以自己部署的中文语音与任务助手。Mac 提供桌面工作台、悬浮球和本机工具；iPhone 可以处理本机事务、与助手交谈，也可以把任务交给自己的 Mac，稍后查看进度和结果。

**第一次使用？** 从安装开始，跟着手册在 Mac 创建第一个文件、在 iPhone 记一条笔记，再按需连接两台设备。[中文使用手册](docs/user-guide.md) · [下载安装包](https://github.com/Hector-zhiyu/jarvis-assistant/releases/latest)

| 我想做什么 | 从哪里开始 | 需要准备 |
| --- | --- | --- |
| 先试 iPhone 界面和本机工具 | 用 Xcode 打开 `ios/Jarvis.xcodeproj`，选择 `Jarvis` 和 iPhone 模拟器，点 Run | Mac、Xcode 26.5 或更新版本、iOS 模拟器运行时 |
| 在自己的 iPhone 使用 | 用自己的 Team 和唯一 Bundle ID 构建，选择自己的 iPhone，点 Run | iOS 17 或更新版本；开发签名安装时按 iOS 提示启用开发者模式 |
| 在 Mac 上使用 | 在下方快速启动中运行三条命令 | macOS、Node.js 24、Xcode 命令行工具、Python 3 |
| 语音聊天、手机交办 Mac 任务 | 部署自己的中继，在自己的两端配对 | 双端可达的 HTTPS 地址；云端模型功能需要自己的 OpenAI 项目密钥 |

## Mac 快速启动

从 GitHub 克隆或解压源码，在包含 `package.json` 的目录打开终端。

```sh
npm ci
npm run native
npm start
```

打开系统设置，配置自己的模型密钥。第一次运行可以先查看界面、选择工作目录，然后按实际用到的功能授予麦克风、日历或辅助功能等权限。桌面本地语音和唤醒所用的可选模型分别通过 `npm run setup-voice`、`npm run setup-wake` 安装，两项都需要 `uv`。要生成本机 App，运行 `npm run package`，产物在 `dist/JARVIS.app`。

也可以用终端配置模型。把 `.env.example` 复制为仅自己可读的 `.env.local`，填写自己的密钥，再显式加载它。用 App 设置保存的密钥会由 macOS 钥匙串支持的加密存储保护。

```sh
(umask 077 && cp -n .env.example .env.local)
# 编辑 .env.local 后启动
node --env-file=.env.local node_modules/electron/cli.js .
```

## iPhone 与 Mac 配对

1. 先运行自己的中继，生成专属于这套安装的 Mac 连接密钥。将服务地址和密钥填入 Mac 的手机连接设置。
2. 在工作台右上角「iPhone 连接」生成一次性配对码，在 iPhone 的连接页面输入自己的服务地址和配对码。手机把设备凭据存入自己的钥匙串。
3. 在手机提交一项简单任务，到 Mac 核对任务，再回手机查看结果。Mac 离线时，中继会保留等待执行的任务；手机本机工具可独立使用。

本机日历、提醒和文件等功能依赖使用者授予的系统权限。调用云端模型时，请求发往使用者配置的服务。每位独立用户应有自己的中继、密钥和数据卷。模型密钥保留在使用者的 Mac 或中继上。

[iPhone 安装、签名与唤醒](ios/README.md) · [中继部署、配对与数据范围](relay/README.md)

## 下载与验证

GitHub Releases 提供按版本归档的源码和下载文件。Mac 下载包标明 CPU 架构，iPhone 的 `.ipa` 是供使用者自行签名的真机包。Mac 发布包为本地临时签名，尚未通过 Apple 公证；从源码构建也可运行。对普通 iPhone，最直接可复现的安装方式是按照上面的 Xcode 步骤选自己的 Team。如果使用个人免费签名，需按 Apple 的有效期续签。各版本的 SHA-256 校验值见 Release 附件。[Apple 开发者账户说明](https://developer.apple.com/help/account/basics/about-your-developer-account)

```sh
npm test
python3 scripts/check-public-tree.py
```

项目的 GitHub Actions 会检查 Git 内容和提交历史、运行测试、编译两端。后续更改和发布流程见 [贡献与维护](CONTRIBUTING.md)。
