# Herald 本地流程验收 · 2026-12-12

受验对象是基于 `2267bb8a6279db830090aaaaacee02369d4b05a9` 的未提交工作树。初始 `main` 与 `origin/main` 一致，工作树干净。下表区分基线代码、原有用例和本次实际运行结果；“部分实现”与“未实现”描述基线，不是将文档设想当成已有功能。

测试使用新建临时目录、随机 ID 的本地 Miniflare D1、合成凭据和虚构消息。浏览器加载 Worker 构建产物，扫描由本地夹具显式触发。DNS 和提供方请求由夹具拦截；TLS 用例只连接本地受控服务。下文的 `sent` 仅表示模拟提供方接受。

## 流程核对清单

用例索引：[D1 接口](../worker/tests/d1.test.mjs)、[路由](../worker/tests/routing.test.mjs)、[历史](../worker/tests/history.test.mjs)、[投递](../worker/tests/delivery.test.mjs)、[提供方](../worker/tests/providers.test.mjs)、[浏览器](../worker/tests/browser.e2e.mjs)。[浏览器验收表](dashboard-e2e.md#working-tree-run-2026-12-12)区分有历史通过记录和本次新增的场景。

| 入口 → 代码依据 | 基线实现及原有测试覆盖 | 本次离线实测结果 |
| --- | --- | --- |
| 同源资源、登录、断开 → [入口](../worker/src/index.ts)、[会话](../frontend/src/worker/hooks/useSession.ts)、[外观](../frontend/src/hooks/useTheme.ts) | 已实现；D1、历史、浏览器覆盖角色、会话和存储受限 | 通过。未知 API 返回 JSON 404，错误方法 405；错令牌 401 清会话，错误绑定 503 保留会话。会话不使用 Cookie；外观可跟随系统、覆盖及恢复，禁用存储仍能登录。 |
| 脚本 `POST /api/ingest`、仪表盘 `POST /api/messages` → [HTTP 校验](../worker/src/api.ts)、[接收事务](../worker/src/store.ts) | 已实现；D1 覆盖鉴权、并发、整批回滚、配置变化 | 通过。8 个同键并发请求得到 1 个 201、7 个 200。不同内容 409，显式目标重排和重复 ID 可重放，空数组 400。第二个任务写入失败时，消息、幂等键、决定和任务计数全部为 0。 |
| 自动匹配、显式选择 → [规则](../worker/src/routing.ts)、[规则编辑](../frontend/src/hooks/useRouting.ts) | 已实现；路由、D1、浏览器覆盖条件、合并、默认回退和版本冲突 | 通过。规则内部全部匹配，命中集合去重；失效目标拒绝整条消息。并发改规则会重算接收结果；编辑遇 409 或重新加载遇 503 后仍保留草稿，确认重载后可清空规则。 |
| 未确认发送 → [草稿](../frontend/src/worker/hooks/useComposer.ts)、[发送页](../frontend/src/worker/SendMessage.tsx) | 部分实现；已有丢响应、切页和目标失效用例，未覆盖改稿被拒；无原稿恢复按钮 | 通过。原稿已提交但丢响应，改稿被拒后返回原稿得到 200 和原 ID，仅一份投递。恢复操作本身不发送；修改后另发仍为 201。 |
| 创建、编辑和启停目标 → [地址与凭据](../worker/src/target-config.ts)、[管理操作](../frontend/src/worker/hooks/useTargets.ts) | 部分实现；已有明文复制地址、改址、凭据保留、DNS 和版本检查 | 通过。编码主题、设备键和路径规范化边界返回 422，不落库、不回显。ntfy 同址省略保留令牌，null 和纯空白拒绝，空串明确移除。停用不解析 DNS，启用校验失败不生效。缺少目标 ID、版本不符或返回非预期响应时不报告成功，区分存储结果不明和认证配置错误。 |
| 停用、移除默认、删除 → [目标页](../frontend/src/worker/Targets.tsx)、[条件写入](../worker/src/store.ts) | 部分实现；已有规则警告及删除依赖检查，未实现带版本的删除 | 通过。其他默认目标变更时重新提示；读取失败、断开或取消均不盲写。旧版删除 409，错误版本参数 400；规则引用或活跃任务仍阻止删除，删除后失败记录保留且不可重试。 |
| 旧地址复核 → [迁移 0006](../worker/migrations/0006_revalidate_publish_paths.sql)、[编辑器](../frontend/src/worker/components/TargetForm.tsx) | 部分实现；已有旧目标限制，未覆盖旧编码路径和仪表盘原 ID 修复 | 通过。临时库从 0005 升至 0006 后，旧回执仍可重放，错误目标不再接收新消息。原 ID 修复后恢复默认接收，旧任务未改写。旧 Bark 地址隐藏，ntfy 既有失败修复后可重排。 |
| 消息列表、详情、失败筛选 → [历史查询](../worker/src/message-history.ts)、[读取与轮询](../frontend/src/worker/hooks/useMessages.ts) | 部分实现；已有游标、同时间戳、状态计数和旧响应取消用例，未覆盖文本内的 NUL | 通过。预览保留 NUL 后的内容且按 200 个 Unicode 码点截断；详情保留全文。失败筛选先于分页，重排最后一个失败后移出。1,000 与 10,000 条失败记录下，首页、下一页和深页分别读取 305、307、307 行。 |
| 定时扫描 → [执行器](../worker/src/delivery-runner.ts)、[领取与结果写入](../worker/src/delivery-store.ts) | 已实现；投递用例覆盖并发、租约、退避、故障恢复和错误密钥 | 通过。并行扫描共享 4 个名额，过期结果不能写回；结果写入失败停止继续领取并可恢复。投递中修改地址、令牌、规则及启用状态后，下一次领取使用原目标的新连接，新消息才走新规则。 |
| Bark、ntfy、Gotify → [提供方适配器](../worker/src/providers/http.ts) | 已实现；已有本地 HTTP/TLS、DNS、负载大小和错误分类用例 | 通过。验证请求路径、文本和优先级，错误证书、超时、混合地址和重定向均未被当成成功。ntfy 4096 字节正文仅令该任务终止，另一目标仍成功。新建 MQTT 未实现且按契约拒绝。 |
| 失败详情 → [目标识别](../frontend/src/worker/lib/targetAvailability.ts)、[修复入口](../frontend/src/worker/components/MessageDetail.tsx) | 未实现直达编辑；已有同名任务、跨视图保留和单独编辑用例 | 通过。同名规则选择与显式选择写入不同目标 ID。目标改名后仍编辑对应 ID；保存不派发。5 次失败后手动重排，第 6 次仅发送到修正的主题，原回执和历史名称保留。离开详情不打开迟到的编辑器。 |
| 单项、批量重排 → [重试交互](../frontend/src/worker/hooks/useDeliveryRetry.ts)、[重排事务](../worker/src/delivery-store.ts) | 部分实现；原有投递、浏览器用例覆盖仅失败可重排和逐项跳过 | 通过。并发重试得到 200 和 409；批量按首次出现顺序返回。错误 ID、缺项及未知原因不报告成功。丢失确认后只读刷新，不重放写入。已确认重排后详情暂时 503 不重新提供旧重试按钮。 |
| `/health`、连接页 → [健康读取](../frontend/src/lib/api.ts)、[调度提示](../frontend/src/worker/components/SchedulerNotice.tsx) | 已实现；投递、浏览器覆盖无扫描、过期、活跃以及 D1 不可用 | 通过。健康请求未发送管理凭据。仅有到期任务且扫描缺失或过期时显示队列警告。新鲜心跳不覆盖投递状态。 |
| 确认清理 → [连接页](../frontend/src/worker/Connection.tsx)、[保留条件](../worker/src/delivery-store.ts) | 部分实现；原有过期边界、混合结果和权限用例，未覆盖缺失确认计数 | 通过。取消不发请求，忙时 Escape 不关闭。仅清除全部成功且最新完成时间早于截止点的合成历史；失败和未完成记录保留。被清除的键可重新接收，保留的键仍重放。计数缺失时不报告成功、不自动再清理。 |

## 调用方与契约变化

- 发送页区分未确认原稿和新发送，恢复动作只更新表单。两个发送接口的幂等键空间、原子提交及投递保证不变。
- 规则、发送页和目标操作展示同名目标的区别。失败详情复用最新配置、凭据选择和版本冲突处理；不按历史名称匹配，不自动重试。
- [删除接口](api/targets.md#deleting-a-target)增加可选 `revision`。仪表盘提交所确认的版本；不带参数的现有调用仍受引用与任务状态限制。目标版本不锁定其他默认目标或整套规则，界面复核不是跨资源原子保证。
- [地址及凭据校验](api/targets.md)适用于目标写入方；旧 Bark 和 ntfy 的缓存检查由 0006 失效。只在一次性 D1 上应用迁移。重排和清理的 HTTP 返回结构不变。

## 主会话验收证据

环境：macOS 26.7.3 arm64，Node 24.24.0，pnpm 10.30.1，Miniflare 5.20261207.1，Edge 159.0.4402.55，LibreSSL 3.3.6。仓库根执行，使用已安装依赖；构建在浏览器检查之前。

| 命令 | 最终结果 |
| --- | --- |
| `corepack pnpm@10.30.1 --dir worker test` | 退出 0；59 通过，0 失败，0 跳过 |
| `corepack pnpm@10.30.1 --dir worker build` | 退出 0；Worker 类型检查和同源资源构建通过 |
| `corepack pnpm@10.30.1 --dir worker test:browser` | 退出 0；27 通过，0 失败，0 跳过 |
| `corepack pnpm@10.30.1 --dir frontend lint`、`corepack pnpm@10.30.1 --dir frontend typecheck` | 均退出 0 |
| `node scripts/sync_version.mjs --check`、`node scripts/sync_openapi.mjs --check` | 均退出 0；版本 1.0.0，规范与路由模型一致 |
| `git diff --check` | 退出 0 |

修复前的定向回归输出节选（同名测试可用 `node --test --test-name-pattern` 定位）：

| 观察点 | 关键输出或差异 |
| --- | --- |
| 改稿被拒再发原稿 | `201 !== 200` |
| 复制地址、同址 null 令牌 | `201` / `200` 而非 `422`；模拟适配器返回 `delivered: true` 而非 `unsupported_target` |
| 目标写入及删除 | `missing ID is not a creation confirmation`：`1 !== 0`；最后默认目标确认前出现写请求；旧版本删除 `204` 而非 `409 target_changed` |
| 历史预览 | `+ ''`、`- '\x00Important alert'` |
| 重排和清理 | `an invalid reply is not a retry outcome`、`the current delivery is no longer failed` 均为 `1 !== 0`；界面出现 `Removed undefined` |

## 未提交工作树复审

在同一基线和环境复跑上表命令，最终退出码均为 0。Worker 59 项、[浏览器 38 项](dashboard-e2e.md#review-of-the-uncommitted-build)通过，均无失败或跳过。浏览器套件曾因 `connect EADDRNOTAVAIL 127.0.0.1` 退出 1，本地端口释放后原命令通过。除浏览器新增场景外，Worker 用例还验证了旧 Bark 设备地址不能靠替换设备键恢复投递，混合百分号转义或 URL 规范化也不能使设备键随地址返回。合法根地址与新凭据仍可修复原 ID。

## 验证边界

- **未验证**：真实托管调度、远程 D1 提交结果不明时的实际表现、外部 DNS/提供方、终端展示和备份恢复。没有启动真实集成或服务器验收。接收幂等不等于外部恰好一次投递。
- **部分验证**：Edge 运行交互用例；另在本轮较早的本地构建抽查 390、768、1440 像素截图。不是物理设备、跨浏览器或全主题视觉验收。
- **阻塞**：已授权的离线检查无剩余阻塞。以上外部项目不在本轮授权范围内。
