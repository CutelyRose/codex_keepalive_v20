# Docker / 1Panel 部署

镜像：`ghcr.io/cutelyrose/codex_keepalive_v20:latest`，支持 Linux amd64 / arm64。保留 SQLite，运行一个副本，通过服务器 IP 和端口访问。

## 1. 登录镜像仓库

当前 GitHub 仓库为私有仓库。首次拉取前，在 1Panel「容器 → 镜像仓库」添加：

| 项目 | 值 |
| --- | --- |
| 仓库地址 | `ghcr.io` |
| 用户名 | 有权访问仓库的 GitHub 用户名 |
| 密码 | 该用户的 GitHub Personal Access Token (classic)，包含 `read:packages` 权限 |

命令行可使用 `docker login ghcr.io -u <GitHub用户名>`，在密码提示中粘贴上述 Token。

## 2. 在 1Panel 创建容器

拉取镜像后创建容器，填写：

| 项目 | 值 |
| --- | --- |
| 镜像 | `ghcr.io/cutelyrose/codex_keepalive_v20:latest` |
| 端口 | 宿主机 `8787` → 容器 `8787/TCP` |
| 持久化 | 新建命名卷，挂载到 `/app/any/data` |
| 重启策略 | `unless-stopped` |
| 副本数 | `1` |

只需设置两个环境变量，替换实际服务器 IP 和密码：

```dotenv
ANYROUTER_ORIGIN=http://实际服务器IP:8787
ANYROUTER_PASSWORD=替换为随机管理密码
```

在 1Panel 的环境变量表单中直接填写值，不要额外加引号。镜像已监听 `0.0.0.0:8787`，无需修改容器内部端口。

放行宿主机对应端口后，打开 `http://实际服务器IP:8787`，在登录页输入 `ANYROUTER_PASSWORD`。若改用宿主机端口 `9000`，端口映射填 `9000:8787`，`ANYROUTER_ORIGIN` 同时改为 `http://实际服务器IP:9000`。地址必须与浏览器访问地址一致，不带路径；403 时先检查该配置。

## 3. 使用 Compose 部署

也可以只下载仓库根目录的 `compose.yaml` 和 `.env.example` 到服务器同一目录，将 `.env.example` 复制为 `.env` 后填写：

```dotenv
ANYROUTER_ORIGIN=http://实际服务器IP:8787
ANYROUTER_PASSWORD='替换为随机管理密码'
ANYROUTER_HTTP_PORT=8787
```

`.env` 中用单引号包围密码可以保留 `$` 等字符。完成镜像仓库登录后，在该目录执行：

```sh
docker compose pull
docker compose up -d
docker compose ps
docker compose logs --tail=50
```

1Panel 容器编排也可导入同一份 Compose。数据写入命名卷 `anyrouter_data`；更新、重建和普通 `docker compose down` 会保留数据。不要使用 `down -v`。

## 4. 运行与通知

```sh
curl -fsS http://127.0.0.1:8787/api/health
```

健康接口无需登录，只返回服务是否可用。登录页公开，Key 和任务接口要求登录。登录凭证使用 HttpOnly Cookie，有效期 7 天；退出登录、服务重启或修改管理密码后需重新登录。右上角可退出登录，服务端任务继续运行。

Key、别名、服务地址和模型缓存统一保存在数据卷内 `notifications.sqlite` 的 `api_keys` 表。管理界面按原文显示 Key，仅登录后可见；任务记录本身只保存 Key ID。原浏览器 Key 在首次进入工作区时迁入服务器，保留原 ID；全部写入成功后才清除本地副本，失败可重试。更换设备后登录同一站点，进入 Key 管理即可读取服务器列表。

「账号签到」使用用户名／邮箱和密码，账号与签到日程保存在同一数据库的 `checkin_accounts` 表。默认添加后立即签到，以后每天北京时间 08:00 自动执行；可以手动刷新余额，关闭网页后自动签到继续。密码不通过查询接口返回，数据库和备份包含凭据。

签到功能需要重新构建包含本次修改的镜像：Dockerfile 已安装 Chromium，设置 `ANYROUTER_CHROME_PATH=/usr/bin/chromium`，支持 amd64 / arm64。无需额外挂载浏览器配置或开放浏览器调试端口。浏览器进程最多同时运行两个，请为容器预留运行浏览器的内存；本地启动可安装 Chrome / Chromium / Edge 并按需设置同名环境变量。站点要求人机验证或二次验证时，页面会显示提示，需前往站点处理。

Compose 保持只读根文件系统，`/tmp` 使用上限 256 MiB 的临时内存盘。镜像将 Chromium 配置与缓存分别放在 `/tmp/anyrouter-config`、`/tmp/anyrouter-cache`（`XDG_CONFIG_HOME` / `XDG_CACHE_HOME`），使 Crashpad 和浏览器能够以 `node` 用户启动。升级已有 Compose 部署时同步更新 `compose.yaml` 的 `/tmp` 大小；账号与签到日程仍持久化到 `/app/any/data`。

在设置或新建任务的「成功通知」中先选择推送方式，再填写显示的参数；留空关闭通知：

- **ShowDoc（默认）**：从 [ShowDoc 推送服务](https://push.showdoc.com.cn/)复制完整的 `https://push.showdoc.com.cn/server/api/push/<推送密钥>` URL。
- **Server 酱**：填写 SendKey，支持 `SCT…`（Turbo）和 `sctp…`（Server 酱 3）；标签可填 `服务器报警|图片`。
- **Telegram**：填写 Chat ID 和 Bot Token。

浏览器、服务端两端共用通知队列。首次成功或故障恢复后通知，持续保活成功不重复推送，冷却 300 秒；临时失败最多投递 5 次，重启继续未完成通知。`sent` 表示通知平台接口已确认受理。

创建任务可选浏览器、服务端或双端。关闭页面后需要继续运行的任务使用服务端；双端分别请求上游并独立计数。服务端模型请求和通知遵守容器的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 环境变量。

## 5. 更新、备份与恢复

更新镜像：

```sh
docker compose pull
docker compose up -d
```

1Panel 直接创建的容器可重新拉取 `latest` 并重建，保留原数据卷和环境变量。每次发布也提供完整 Git 提交 SHA 标签；需要固定版本时，在 `.env` 设置 `ANYROUTER_IMAGE=ghcr.io/cutelyrose/codex_keepalive_v20:<完整提交SHA>`。

保持同一 Compose 项目名和数据卷。服务端任务保存在 `notifications.sqlite` 的 `tasks` 表，重启后恢复启用任务，暂停和终态保持。SQLite 使用 WAL，备份前停止容器，再复制整个数据目录：

```sh
docker compose stop
install -d -m 700 backup
docker compose cp anyrouter:/app/any/data ./backup/
docker compose start
```

恢复时先停止容器，执行 `docker compose cp ./backup/data/. anyrouter:/app/any/data/`，通过 1Panel 将数据目录属主设为 `1000:1000`、目录权限 `700`、数据库权限 `600`，再启动。备份包含服务器 Key 和通知凭据，应保存在受限目录。

浏览器 localStorage 随浏览器和站点地址区分，首次访问服务器站点需要重新配置浏览器任务。

## 6. 安全边界

- 管理密码是唯一入口：登录后可以看到全部 Key 原文，也可以让服务器向任意地址发请求。请使用长随机密码；远程监听时空密码会被拒绝启动，密码短于 12 位或站点使用明文 HTTP 时启动日志会给出警告。
- 用 HTTP 访问时，管理密码、API Key 和通知凭据都以明文经过网络。对外提供服务请通过 1Panel 反向代理启用 HTTPS，并把 `ANYROUTER_ORIGIN` 改成 `https://` 地址，登录 Cookie 会随之带上 `Secure`。
- 服务端不跟随上游 3xx 重定向。被跟随的重定向会把 `x-api-key` 和会话头转发到别的域名，因此任务遇到重定向会直接报错，并提示直接填写最终地址。
- 静态页面只允许加载本站脚本（CSP 无 inline script），所有响应带 `X-Content-Type-Options: nosniff`；跨站请求由 Host / Origin / Sec-Fetch-Site 校验和 `SameSite=Strict` Cookie 拦截。
- 数据卷里的 `notifications.sqlite` 保存 Key 原文与通知凭据，请按密钥文件保存和备份，权限按第 5 节设置。
- 只运行一个副本、只有一个管理员：Key 原文只在登录后的界面显示，任务记录本身只保存 Key ID。

## 镜像发布与配置

推送 `main` 或手动运行 [Docker 工作流](https://github.com/CutelyRose/codex_keepalive_v20/actions/workflows/docker.yml) 会执行类型检查和集成测试，构建并推送 amd64 / arm64 镜像。工作流实际启动 amd64 容器，检查认证、非 root 用户及 SQLite 重启恢复，全部通过后才更新 `latest`。

镜像以 UID/GID `1000:1000` 运行；Compose 使用只读根文件系统、独立数据卷和日志大小限制。只运行 **一个副本**，多个实例会重复调度同一任务。健康检查失败显示 unhealthy；Docker 重启策略处理进程退出，不会仅因 unhealthy 状态自动重启。

| 环境变量 | 用途 |
| --- | --- |
| ANYROUTER_ORIGIN | 浏览器访问地址，容器部署必填 |
| ANYROUTER_PASSWORD | 管理密码，容器部署必填 |
| ANYROUTER_HTTP_PORT | Compose 的宿主机端口，默认 8787 |
| ANYROUTER_IMAGE | Compose 拉取的镜像，默认本仓库 latest |
| ANYROUTER_HOST | 服务监听地址，镜像已设为 0.0.0.0 |
| ANYROUTER_PORT | 服务内部监听端口，镜像已设为 8787 |
| ANYROUTER_DATA_DIR | 数据目录，镜像已设为 /app/any/data |
| HTTP_PROXY / HTTPS_PROXY / NO_PROXY | 可选，服务端请求使用的代理 |
