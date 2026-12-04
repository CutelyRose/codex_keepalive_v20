# AnyRouter 双端调度与自动保活

同一页面管理浏览器和服务端任务，支持管理密码登录、服务器共享 Key、双端同时调度、成功后自动保活，以及 ShowDoc / Telegram / Server 酱通知。服务端任务由 Node 服务调度，关闭页面后继续运行。探活次数与单轮并发不设固定最大值，按填写的正整数执行。

**账号签到**：在「账号签到」中添加 AnyRouter 用户名／邮箱和密码，默认保存后立即签到，此后每天北京时间 08:00 自动执行（可修改时间或关闭）。支持手动签到、单账号及全部账号刷新余额，显示剩余额度、累计消耗与查询时间。服务重启后会补跑到期的自动签到。登录流程参考 [new_checkin](https://github.com/githubliangliang/new_checkin)，本地运行需要 Chrome / Chromium；本次 Docker 构建已加入 Chromium 依赖。

**换会话保活任务**（浏览器 / 服务端 / 双端）：单 Key 挤入后自动保活；保活失败或异常断流后先在原会话恢复期内（默认 15 秒）重试原 `Session-Id`，超时未恢复则自动切换全新 `Session-Id` 持续挤占，并在卡片、详情和成功通知中同步展示最新 `Session-Id`。

**Key 池任务**（服务端）：多选 Key 一起挤入，首个成功号独自保活，其余待命。保活号失败或异常断流后独自恢复（默认 15 秒），仍未成功则全池重新竞争；持续重试到成功或手动停止。

## 1Panel 部署

镜像：`ghcr.io/cutelyrose/codex_keepalive_v20:latest`（Linux amd64 / arm64）。

当前仓库私有：先在 1Panel 添加镜像仓库 `ghcr.io`，使用有访问权限的 GitHub 用户名及含 `read:packages` 权限的 Personal Access Token (classic) 登录。

拉取镜像、创建一个容器，映射端口 `8787:8787`，将命名卷挂载到 `/app/any/data`，设置重启策略 `unless-stopped`，填写：

```dotenv
ANYROUTER_ORIGIN=http://实际服务器IP:8787
ANYROUTER_PASSWORD=替换为随机管理密码
```

放行端口后访问上述地址，在登录页输入管理密码。Key 保存到服务器 SQLite，登录同一站点即可跨设备使用；管理界面按原文显示 Key，任务卡片同时显示各自关联的 Key。对外提供服务时请按[部署说明的安全边界](DEPLOY.md)启用 HTTPS：HTTP 下管理密码与 Key 明文传输，启动日志会给出警告。完整配置、Compose、更新与备份见 [部署说明](DEPLOY.md)。

## 开发与文档

- [网页使用与本地启动](any/README.md)
- [双端调度实现](any/TECHNICAL.md)

推送 `main` 自动触发 [Docker 工作流](https://github.com/CutelyRose/codex_keepalive_v20/actions/workflows/docker.yml)。测试和容器重启验证通过后，发布 `latest` 及完整提交 SHA 标签。
