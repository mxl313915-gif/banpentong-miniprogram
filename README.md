# 钣喷通（第一阶段）G7 / G8 工程说明

Node.js + PostgreSQL 16 后端与微信小程序原生前端（已彻底替换 Mock，全部接口直连真实 PostgreSQL 16；**第一至第四阶段、微信云托管免备案双通道、M10–M16 合同规则/自定义部件库/开发者看板/云托管真机 P0 修复/大字 PDF 手册及多老板独立开通码分流全部落地，并通过 64/64 真实 PG16 自动化实测与 G8 工程预检**）。  
完整变更台账（M0–M16）、AI 接手红线、数据库运维与排错请直接阅读 **[《系统维护手册与 AI 接手指南》](docs/MAINTENANCE_MANUAL.md)**；微信云托管 5 步极速体验版部署见 **[《微信云托管指南》](deploy/WECHAT_CLOUDRUN_GUIDE.md)**；上线放行签核见 **[《G8 发布门禁与签核清单》](docs/governance/G8_发布门禁与签核清单_V1.0.md)**。

## 目录总览
| 路径 | 内容 |
|---|---|
| `db/migrations/001–013` | PostgreSQL 16 DDL（schema `bpt`），覆盖身份权限、合同规则、施工/更正/返工、月度清单、4S 结算、G5 对账、G6 双摘要链、手机号加密、脱敏导出、Outbox 重试与多老板独立开通码 |
| `db/g6_reference/` | G6 快照双摘要修复版独立参考 SQL `200_g6_snapshot_hash_up_v1.1.sql`（已正式集成至 `011`） |
| `db/seed/dev_seed.sql` | 本地开发/测试种子数据（两家门店：有规则 / 无规则；禁止用于生产） |
| `backend/` | Node.js + PostgreSQL 后端服务（G5 纯函数引擎 + S3/COS SigV4 对象存储 + Outbox Worker + 12 个领域服务、58 个 `/v1/*` 接口 + `/healthz`、64 项真实 PG16 实测） |
| `miniprogram/` | 微信小程序原生端（18 个原生页面：4-Tab 首页/业务/消息/我的 + 真实/演示双通道登录/登记/历史/详情/返工/门店/员工/合同规则[含自定义部件库]/审批/清单/结算/对账/数据导出/开发者运营与开户看板） |
| `deploy/` | 生产部署套件（`Dockerfile`、`docker-compose.prod.yml`、`nginx/bpt.conf`、`systemd/`、`DEPLOY_GUIDE.md`、`WECHAT_CLOUDRUN_GUIDE.md` 与 `bpt-cloudrun-release.zip`） |
| `docs/api/openapi.yaml` | OpenAPI 3.0.3 契约提案（50 路径 / 58 操作，待负责人签核） |
| `docs/governance/` | `G6-LEGACY-REM-001` 实跑报告与证据 + `G8_发布门禁与签核清单_V1.0.md` |
| `docs/manuals/` | 老板产品宣传手册（7 页）+ 三角色独立 PDF 操作说明书（老板 5 页 / 业务员 5 页 / 漆工 4 页），V1.1 大字舒朗多页版，适配微信手机直接阅读与打印 |
| `docs/MAINTENANCE_MANUAL.md` | **系统维护手册与 AI 接手指南**（全量变更台账 M0–M16、红线、API 矩阵、页面地图、上线清单与排错） |
| `tests/` | 前端无符号/有符号 6 位定点小数纯函数测试 |

## 本地快速启动（Windows PowerShell）

```powershell
# 首次安装依赖
cd backend
npm.cmd install

# 终端 1：启动内嵌 PostgreSQL 16（127.0.0.1:54329/bpt，自动执行 001–012 迁移 + 种子数据）
npm.cmd run db:dev

# 终端 2：启动后端 API（http://localhost:3000）
npm.cmd start
```

- 健康检查：`curl.exe http://127.0.0.1:3000/healthz` → `{"ok":true,"db":true,"storageDriver":"local"}`
- 微信开发者工具：导入 `miniprogram/`，勾选“不校验合法域名”，可使用 `mock-owner`（老板）、`mock-salesperson`（业务员）或 `mock-painter`（漆工）登录联调。

## 回归测试与常用运维脚本

```powershell
node tests\plate-qty.test.js          # 前端 6 位定点小数（无符号/有符号）纯函数测试
cd backend
npm.cmd test                          # 63 项真实 PostgreSQL 16 全量回归（含云托管大图分片/PATCH/照片回读、创世激活、自定义部件库、平台运营看板、G5/G6、S3 SigV4、故障注入）
npm.cmd run db:migrate                # 对 DATABASE_URL 执行幂等迁移（001–012）
npm.cmd run db:demo                   # 灌入 2026-12 全链路演示数据（仅限本地开发，生产自动拒跑）
npm.cmd run db:partitions             # 预建 business_event / audit_log 未来按月分区
npm.cmd run worker:outbox             # 启动独立 Outbox 异步消费者（支持 -- --once 单次批处理）
npm.cmd run gate:g8                   # 执行 G8 发布门禁自动化预检（生产上线前加 -- --strict）
```
