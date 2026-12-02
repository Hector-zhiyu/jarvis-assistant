# 自托管手机中继

一个中继服务连接一位使用者的 Mac 和最多八部已配对的 iPhone。Mac 主动轮询中继，手机可以在 Mac 离线时提交任务、查看旧结果，或使用已配置的云端聊天。每部手机只能读取自己的任务、操作确认、聊天回执和交付文件。**同一中继中的显式长期记忆会在全部已配对设备之间共享**。为另一位使用者部署时，请提供独立进程、连接密钥与数据卷。

## 在本机启动

打开终端，从仓库根目录执行以下命令。首次配置时，生成本次安装专用的随机密钥，将输出粘贴到 `relay.env` 的 `JARVIS_MAC_TOKEN=` 后面。Mac 应用稍后会使用同一密钥。

```sh
cd relay
umask 077
cp -i relay.env.example relay.env
chmod 600 relay.env
openssl rand -hex 32
```

使用 Docker Compose 启动后，健康检查应返回 `{"ok":true}`。宿主机的 HTTP 端口仅绑定到环回地址，SQLite 保存在 `relay-data` 命名卷中。

```sh
docker compose up --build -d
curl --fail http://127.0.0.1:8787/healthz
```

也可以在同一目录用 **Node.js 24** 直接运行。中继只使用 Node 内置模块，数据库默认位于 `data/relay.sqlite`。

```sh
node --env-file=relay.env server.cjs
```

以上两种启动方式使用同一端口，任选一种即可。命令行测试和 iOS 模拟器可使用 `http://127.0.0.1:8787`。**实体 iPhone 需要双端均可访问并信任的 HTTPS 地址**。

## 为实体 iPhone 提供 HTTPS

如果已有 HTTPS 反向代理，将它指向宿主机的 `127.0.0.1:8787`。也可以在自己的服务器上使用随附的 Caddy 配置。

1. 将自有域名的 DNS 指向服务器，并使服务器的 TCP 80 和 443 端口可达。
2. 在 `relay.env` 中设置 `JARVIS_RELAY_HOSTNAME` 为该主机名，`JARVIS_RELAY_PUBLIC_ORIGIN` 为相应 HTTPS 源地址，例如 `https://relay.example.org`。
3. 在服务器的 `relay/` 目录运行以下命令，等待 Caddy 为域名取得证书。在 iPhone 的 Safari 打开该域名的 `/healthz`，核对成功响应。

```sh
docker compose --env-file relay.env -f compose.yaml -f compose.https.yaml up --build -d
```

其他容器平台也可以用仓库的 `relay/` 作为**构建上下文**，选用该目录中的 `Dockerfile`。让平台向容器 8787 端口转发 HTTPS 请求，在秘密变量中配置 Mac 密钥，给 `/data` 挂载可由容器内 `node` 用户写入的专用持久卷。使用单副本，每个 SQLite 库只运行一个中继进程。平台分配其他端口时，请设置 `JARVIS_RELAY_PORT` 与之匹配。云服务、域名和模型用量由部署者自己的账户承担。

## 配对与撤销

1. 在 Mac 应用中打开 **iPhone 连接**，填入中继的 HTTPS 源地址和 `JARVIS_MAC_TOKEN` 的值，保存后等待连接。可在此选择是否把 Mac 中明确保存的记忆同步给已配对设备。
2. 点击 **生成 iPhone 配对码**。在 iPhone 应用的连接设置输入相同的中继地址和八位数字。配对码五分钟内有效、成功使用一次即失效，连续八次输入错误须重新生成。配对成功后，iPhone 把自己的设备凭据保存在钥匙串中。
3. 从手机提交一项只读任务，打开任务详情查看进度。队列中的任务会等待 Mac 上线，涉及确认的操作须查看预览并作出决定。
4. 在 Mac 的已连接设备列表撤销手机后，中继立即拒绝该设备凭据并取消其待处理队列。已开始的本机操作可到 Mac 查看。更换 Mac 密钥时，同步更新服务端和 Mac。已有 iPhone 凭据的撤销须在设备列表单独操作。

## 模型、推送与数据

- 队列、配对与文件传输可独立运行。要启用手机的云端聊天或语音，在中继配置本次安装自己的 `OPENAI_API_KEY`，重新启动服务。文字默认使用 `gpt-6-luna`，实时语音默认使用 `gpt-realtime-2.1`。模型可分别通过 `JARVIS_CHAT_MODEL` 和 `JARVIS_REALTIME_MODEL` 指定，请使用自己的 OpenAI 项目可访问的型号。文字请求包含用户输入、近期消息以及部分显式共享记忆。语音使用在中继申请的 60 秒临时连接凭据，由 iPhone 直接与 OpenAI 交换音频。[文字模型](https://developers.openai.com/api/docs/models/gpt-6-luna) · [语音模型](https://developers.openai.com/api/docs/models/gpt-realtime-2.1)
- 推送为可选功能。填写自己的 `APNS_TEAM_ID`、`APNS_KEY_ID`、`APNS_TOPIC`（签名应用的 Bundle ID）及 `APNS_PRIVATE_KEY_FILE`。开发签名选 `development`，发行签名选 `production`。用 Compose 时通过本机的额外配置将 Apple 私钥以只读方式挂载到该路径，使容器用户可以读取。iOS 签名需包含匹配的推送能力，用户需允许通知。推送发送简短状态，详细内容由 App 带凭据读取。未配置推送时可在 App 内刷新。
- 数据库包含配对凭据的摘要、队列、确认记录、任务结果、交付文件、显式记忆、聊天请求摘要、助手回复及推送状态。每项任务最多可上传四个文件，单文件上限为 10 MiB。数据库文件、备份、私钥和环境文件都应保存在部署者受限的存储中。停止服务后可备份整个数据目录，再将备份还原到停止运行的单副本服务。
- Compose 重建容器和普通 `docker compose down` 会保留命名卷。删除卷会移除上述数据。在仅有临时文件系统的平台重新部署后，需要重新配对，已有任务和文件也可能丢失。为一次性本机试用，可在直接运行 Node 时设置 `JARVIS_RELAY_DB=:memory:`，进程退出即清空。

## 运行协议测试

```sh
node --test test/*.test.cjs
```

测试通过本机 HTTP 和临时 SQLite 覆盖配对、设备隔离、撤销、离线队列、重启后的聊天去重、确认与文件下载。模型响应和推送接收方均由测试提供，可在未配置 OpenAI 或 Apple 账户时运行。
