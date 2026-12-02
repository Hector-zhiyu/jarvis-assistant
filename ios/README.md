# JARVIS for iPhone

这个 SwiftUI 客户端提供本机工具，也可以连接自己的中继与 Mac 对话、交办任务。最低支持 iOS 17。请使用 Xcode 26 或更高版本构建。iOS 26 的自然语言本机解析还取决于设备支持、语言和 Apple Intelligence 可用性。内置的常用文字指令可以直接运行。

## 在模拟器试用

1. 在 Mac 打开 `ios/Jarvis.xcodeproj`，选择共享 scheme **Jarvis** 和已安装的 iPhone Simulator，按 **Run**。
2. 首次启动可直接点 **应用 → 手机应用目录**，查看「地图」与「快捷指令」。也可以点 **行动台** 建立档案、记笔记，或在 **日常** 使用手机日历、提醒事项。首次访问受保护的系统数据时由 iOS 请求授权。
3. 文字输入「列出手机应用」即可查询本机目录。通用对话与连续语音需要完成中继配对。

从仓库根目录编译模拟器版本：

```sh
xcodebuild -project ios/Jarvis.xcodeproj -scheme Jarvis \
  -configuration Debug -destination 'generic/platform=iOS Simulator' build
```

## 安装到自己的 iPhone

1. 在 Xcode 设置中登录自己的 Apple 账号。在 iPhone 上启用开发者模式，连接 Mac 并完成信任。
2. 创建 `ios/Signing.local.xcconfig`，填入自己可签名的反向域名标识和 Xcode 中的 Team ID。这个文件已被 Git 忽略。

   ```xcconfig
   JARVIS_BUNDLE_ID = org.example.myassistant
   DEVELOPMENT_TEAM = YOUR_TEAM_ID
   ```

3. 主 App、Live Activity 扩展与钥匙串均从此基础标识派生。选择自己的 iPhone 运行 **Jarvis**。长期升级请沿用同一团队与标识。

## 配对和数据流

1. 按[中继部署说明](../relay/README.md)启动自己的服务。真机需要手机能访问、且 iOS 信任其证书的 HTTPS 服务地址。模拟器支持本机环回 HTTP，例如 `http://127.0.0.1:8787`，端口须与实际中继一致。
2. 在 Mac 客户端 **系统设置** 的 iPhone 中继区域填入服务地址、Mac 凭据，连接后生成八位一次性配对码。
3. 在 iPhone 首页轻点 **Mac 未配对**，输入同一地址、配对码与设备名称，再点 **配对 iPhone**。成功后可查看连接状态。手机使用的设备令牌由中继签发，存储在本机钥匙串。可在 Mac 撤销设备。

| 功能 | 所需条件 |
| --- | --- |
| 本机档案、笔记、已导入资料、应用目录 | iPhone 本地可用。日历、照片、联系人等依赖用户授予相应权限 |
| 天气、网页查询、地图路线、用户连接的邮件账户 | 对应在线服务可访问。天气会向 Open-Meteo 发送所查询的城市 |
| 文字对话、实时语音 | 已配对的中继与用户配置的模型密钥。手机直连 OpenAI 实时服务，使用中继签发的短期凭据。音频、转写、近期上下文及所调用工具的结果可能发送给模型 |
| Mac 任务、审批、文件 | 两端连接同一中继。Mac 在线后处理排队的任务。前台可刷新进度、下载结果 |
| 跨设备记忆 | 用户自己的中继存储。可从「记忆」查看和删除。设备学习到的偏好可关闭，相关上下文可能随对话发送 |

本机持续待命默认关闭。在已配对的 **设备连接** 页面可自行开启，依赖可用的本机语音识别。已开始的音频会话可以在锁屏后继续，来电与系统中断会影响连接。强退、重启或首次授权后需回到应用操作。快捷指令与 Siri 能否在锁屏时运行由 iOS 决定。

## 自定义应用与快捷指令

- 打开系统「快捷指令」，新建一条「打开 App」操作并选定应用，取一个名字。在 JARVIS 的 **应用 → 手机应用目录** 填入显示名称和完全一致的快捷指令名称，再输入「打开〈显示名称〉」。目录存储在当前设备。iOS 接收启动请求后，由系统处理实际跳转。
- 要使用 Siri 或动作按钮，在快捷指令中添加 **JARVIS 开始语音** 或 **JARVIS 原生语音唤醒**。也可用「打开 URL」访问 `jarvis-assistant-voice://start`。首次开启语音需完成配对与麦克风授权。
- 语音电话、短信和邮件的系统交接需要对应的快捷指令。以下命令用自己的签名信息生成快捷指令文件。安装本机 App 后，将生成文件传到 iPhone、逐一检查并导入；系统可能另外要求授权。请将两个参数替换为上文的实际配置。

  ```sh
  python3 scripts/create-iphone-communication-shortcuts.py \
    --bundle org.example.myassistant --team YOUR_TEAM_ID --output-dir "$TMPDIR/jarvis-shortcuts"
  ```

  使用 `scripts/create-iphone-chat-share.py` 和相同参数，可生成分享菜单的文件、文字收存动作。iOS 仅向应用提供用户主动分享或选取的内容。

## 测试

从 Xcode 选择模拟器，按 **⌘U** 运行首次配对页与本地目录 UI 测试。使用干净的模拟器和默认空白中继配置。命令行可使用：

```sh
xcrun simctl list devices available
xcodebuild -project ios/Jarvis.xcodeproj -scheme Jarvis \
  -destination 'platform=iOS Simulator,id=SIMULATOR_UDID' -parallel-testing-enabled NO test
```

真实配对的 UI 测试需要 Node.js 24+ 和已安装的 iOS Simulator。下列命令启动独立的环回中继，让模拟器通过界面输入一次性配对码，重启应用检查钥匙串恢复，并核对中继实际登记的设备。使用新的结果文件路径。

```sh
node ios/tests/pair-simulator.cjs SIMULATOR_UDID /tmp/jarvis-pair.xcresult
```

模拟器覆盖流程与协议。真机麦克风、耳机、通话中断、锁屏语音和 APNs 需在自己的设备、签名与网络环境中验证。推送默认关闭。启用时，在主 App 的目标配置选取 `Jarvis/Push.entitlements` 和 `JARVIS_PUSH_ENABLED=YES`，在中继配置匹配的 APNs 身份、环境与主 App bundle ID。
