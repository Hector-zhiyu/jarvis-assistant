# 贡献与发布

`src/` 是 Electron 主进程、界面和 Mac 工具适配层，`native/` 是本机权限与音频辅助程序。`ios/` 包含 iPhone App 与 Companion 扩展，`relay/` 连接每位部署者自己的设备。`tests/` 和 `relay/test/` 保存使用临时目录和合成数据的自动检查。

从 `main` 建功能分支，通过 pull request 合并。说明改动影响的平台、复现步骤及实际验证范围。安装和权限问题可附系统版本、应用版本及脱敏后的错误文字。请把真实联系人、文件、设备编号、服务器地址、聊天记录及签名材料留在本机。

为其他人提供新集成时，将连接信息设为可配置项，首次安装从空状态开始。运行 `npm ci`、`npm run native`、`npm test`；有 iPhone 改动时还应按 iPhone 指南编译主应用与扩展，并在全新模拟器试用。提交前暂存要发布的文件，再用 `python3 scripts/check-public-tree.py` 检查 Git 索引。

维护者发布前应从新检出的提交构建。运行 `npm run package` 生成当前架构的 Mac App，运行 `bash scripts/package-iphone.sh` 生成供他人自行签名的设备包。新安装产生的默认配置和数据目录应为空；核对主 App、扩展、权限及打开流程。在通过检查的提交上打版本标签，在 GitHub Releases 提供对应源码、构建说明、下载文件及 SHA-256。正式公证或商店分发需要独立的发行签名流程。
