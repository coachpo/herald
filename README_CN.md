# Herald

[English](README.md) | 简体中文

Herald 是面向单用户的通知收件箱和持久化转发服务。Cloudflare Worker 同源提供 React 仪表盘与 HTTP API，将消息保存在 D1，并在定时扫描中向 Bark、ntfy 或 Gotify 投递。

只有消息、路由决定和所有选定投递一起提交后，接收请求才会成功返回。投递保证是**至少一次**：提供方接受请求后，Herald 可能尚未记录成功。

## 本地启动

需要 Node.js 24.22+（24.x）与 Corepack。从仓库根目录运行：

```sh
corepack pnpm@10.30.1 --dir frontend install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker exec cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local
```

配置三项[本地测试凭据](docs/operations.md#credentials)，再运行：

```sh
corepack pnpm@10.30.1 --dir worker dev --host 127.0.0.1
```

打开服务输出的环回地址，用管理令牌登录。仓库配置的 D1 绑定使用占位 ID，只供本地使用。

## 发送

先配置受支持的目标及路由规则或默认目标，再用独立的摄取令牌发送：

```sh
curl --fail-with-body -X POST http://127.0.0.1:5173/api/ingest \
  -H "Authorization: Bearer $HERALD_INGEST_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"备份","body":"备份已完成","idempotency_key":"example-backup-1"}'
```

端口以本地服务输出为准。显式提供 `target_ids` 时绕过路由；否则合并所有命中规则的目标，仅在零命中时回退到默认目标。即使规则改变，同一幂等键与相同请求仍返回原回执。`201` 表示入队，不代表已送达。

本地服务不会按 Cron 计划运行扫描，已入队的投递会一直等待，直到用 `curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'` 手动触发一次扫描；每次重试都需要再触发一次。

## 文档

- [Worker](worker/README.md) · [仪表盘与故障恢复](frontend/README.md#recovery)
- [架构与专题索引](ARCHITECTURE.md) · [API](docs/api.md) · [生成的 OpenAPI](docs/openapi.yaml)
- [运维](docs/operations.md) · [安全](docs/security.md)
- [贡献与验证](CONTRIBUTING.md) · [版本记录](CHANGELOG.md) · [决策](docs/adr/)
