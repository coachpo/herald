# Herald

[English](README.md) | 简体中文

Herald 是面向单用户的通知收件箱和持久化转发服务。Cloudflare Worker 同源提供 React 仪表盘与 HTTP API，将消息保存在 D1，并在定时扫描中向 Bark、ntfy 或 Gotify 投递。

只有消息、路由决定和所有选定投递一起提交后，接收请求才会成功返回。仪表盘展示投递结果，并允许单条或批量将失败投递重新入队。投递保证是**至少一次**：提供方接受请求后，Herald 可能尚未记录成功。

在 **Messages** 中选择 **Failed deliveries**，即可查找整个回执历史中的最终失败项，不必逐页翻阅无关消息。

## 本地启动

需要 Node.js 24.22+（24.x）与 Corepack。从仓库根目录运行：

```sh
corepack pnpm@10.30.1 --dir frontend install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker install --frozen-lockfile
corepack pnpm@10.30.1 --dir worker exec cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local
```

配置三项[本地测试凭据](docs/07_operations.md#credentials)，再运行：

```sh
corepack pnpm@10.30.1 --dir worker dev --host 127.0.0.1
```

打开服务输出的环回地址，用管理令牌登录。仓库配置的 D1 绑定使用占位 ID，只供本地使用。应用不会导入旧版本的数据。

## 发送

先配置受支持的目标及路由规则或默认目标，再用独立的摄取令牌发送：

```sh
curl --fail-with-body -X POST http://127.0.0.1:5173/api/ingest \
  -H "Authorization: Bearer $HERALD_INGEST_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"备份","body":"备份已完成","idempotency_key":"example-backup-1"}'
```

端口以本地服务输出为准。显式提供 `target_ids` 时绕过路由；否则合并所有命中规则的目标，仅在零命中时回退到默认目标。即使规则改变，同一幂等键与相同请求仍返回原回执。`201` 表示入队，不代表已送达。

本地服务不会按 Cron 计划运行扫描，已入队的投递会一直等待，直到用 `curl 'http://127.0.0.1:5173/cdn-cgi/local/scheduled?format=json'` 手动触发一次扫描；每次重试都需要再触发一次。有到期投递但近期没有完成扫描时，**Messages** 会显示提示，**Connection** 会显示调度器状态。

## 验证

运行[本地验证命令](docs/07_operations.md#validation)。测试使用一次性 D1 数据库、合成凭据和受控提供方响应。

## 文档

- [Worker 包](worker/README.md)和[仪表盘包](frontend/README.md)
- [架构](docs/02_architecture.md)：接收、调度与投递
- [数据模型](docs/03_data_model.md)：持久记录与保留
- [API](docs/04_api_spec.md)和[生成的 OpenAPI](docs/openapi.yaml)
- [安全](docs/06_security_privacy.md)：凭据、出站校验与隐私
- [运维](docs/07_operations.md)：本地启动、健康状态与恢复
- [仓库指南](docs/09_repo_structure.md)：源码与生成产物职责
