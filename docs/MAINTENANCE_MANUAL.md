# 钣喷通（第一阶段）系统维护手册与 AI 接手指南

> **文档定位**：本手册完整记录本仓库自接手以来的**全部架构决策、数据库变更、历史门禁补测、前后端功能实现、测试证据与排错经验**，确保后续任意工程师或 AI 代理均可按图索骥、有章可循、有据可依地直接接手开发与运维。  
> **当前阶段**：G7 全部 4 阶段工程实现已收口 — **第一至第四阶段、微信云托管免备案双通道、M10 合同规则与自定义部件库、M11 正式小程序体验版上线、M12 平台开发者运营看板、M13 GPT 交叉体检 P0/P1 修复、M14 云托管冷启优化、M15 大字版 PDF 手册及 M16 多老板独立开户（老板开通码 + 真实微信/演示沙箱双通道分流）均已落地，并在真实 PostgreSQL 16.16 上全量实测通过（64/64 PASS）**；当前仅剩正式对外商用时的生产环境变量切换与项目负责人签核放行（见 `deploy/WECHAT_CLOUDRUN_GUIDE.md` 与 `docs/governance/G8_发布门禁与签核清单_V1.0.md`）。  
> **最后同步时间**：2026-12-20（对应迁移 `001`–`013`、REST 接口 58 个 + `/healthz`、小程序原生页面 18 个、正式小程序 `wx795000681cbaa52f` v1.0.4 + 自有微信云托管 `bpt-api-007` 免备案直连、生产部署套件 `deploy/` 与 V1.1 大字多页 PDF 说明书/宣传手册 `docs/manuals/`）。

---

## 0. AI / 工程师快速接手速查卡（必读红线）

在动手修改任何代码或 SQL 前，请务必确认以下 **8 条铁律**：

1. **前端技术栈锁定**：`miniprogram/` 严格采用**微信小程序原生语法（WXML / WXSS / JS）**，严禁引入 React / Vue / Taro / uni-app。底部导航栏按冻结 PRD §2.3 固定为 4-Tab：`首页 / 业务 / 消息 / 我的`，所有角色共用同一小程序。
2. **后端技术栈锁定**：`backend/` 采用 **Node.js (>=20) + Express 4 + PostgreSQL 16**（非微信云开发）。本地开发与自动化测试统一使用 `embedded-postgres` 内嵌真实 PostgreSQL 16.16（已彻底删除旧内存 Mock）。
3. **板块数精度铁律（ADR-007）**：数据库统一使用域 `plate_qty`（非负）与 `plate_qty_signed`（允许为负），底层均为 `NUMERIC(24,6)`；接口线格式一律为**固定 6 位小数字符串**（如 `"1.500000"`）；后端用 `BigInt` 微板块（`1 = 10^6`）运算，前端用整数微板块汇总且仅在展示时 `ROUND_HALF_UP` 为 2 位，**严禁 `Number`/浮点累加，严禁覆盖服务端权威值**。
4. **无有效合同规则红线（PRD §6.7）**：允许漆工登记施工事实（记录标 `PENDING_RULE`、部件标 `NO_EFFECTIVE_RULE`、`panelCount: null`），绝不卡死现场作业；后续由老板补录合同规则后通过不可变新版本 + CAS 补算。
5. **不可变与历史归档红线**：
   - 已落库的迁移文件 `001`–`012` **绝不可原地修改**，后续新表或字段变更必须顺延新增 `013_*.sql`。
   - 版本表、事件账本、审计日志、结算明细、快照表受数据库角色 `bpt_app` 与触发器 `prevent_mutation()` 双重保护，**严禁 `UPDATE` / `DELETE`**，任何更正/修订/关账/重开必须**追加新不可变版本 + CAS 更新根对象指针**。
   - 根目录历史归档 `.zip` 文件为冻结治理资产，**严禁修改或覆写**；严禁伪造负责人签核或实跑证据。
6. **角色权限红线（PRD §4.2–§4.4）**：
   - `DEALER_OWNER`（老板）：全权限（门店、员工邀请与权限、合同规则、补录/更正审批、返工核实、清单发布/关账/重开、4S 结算）。
   - `SALESPERSON`（业务员）：仅限授权门店；可看授权门店全部记录、发起施工更正、预览清单、录入/查看 4S 结算；**禁止**修改合同规则、发布/关账/重开清单、审批或自审。
   - `PAINTER`（漆工）：仅限授权门店本人记录；可登记施工与返工；**严禁**修改已提交记录、访问月度清单管理或内部 4S 结算数据（接口强制 `403`，首页与消息中心彻底隔离不暴露任何结算金额/消息）。
7. **Windows 环境铁律**：PowerShell 下执行 npm 脚本统一使用 **`npm.cmd`**（规避 `PSSecurityException`）；内嵌 PG 16 二进制与数据目录必须留在纯 ASCII 路径（`%LOCALAPPDATA%\bpt-pg16` 与 `%LOCALAPPDATA%\bpt-pgdata`），因为工作区路径含中文会导致 `initdb` 报 UTF-8 编码错误。
8. **实测交付铁律**：每次改动后必须实跑 `node tests\plate-qty.test.js`、`cd backend; npm.cmd test` 及静态校验并记录真实结果；禁止未实跑即宣称通过。

---

## 1. 全量改动台账（Chronological Change Ledger）

本节按时间顺序完整记录本对话中执行的所有变更、决策依据与验证结果：

| 批次 / 编号 | 变更范围 | 核心产出与改动文件 | 验证状态与证据 |
|---|---|---|---|
| **M0 全局扫描与基线对齐** | 扫描 PRD V3.1/V3.2、架构文档、G6 交付包与初始小程序代码 | 1. 补齐并定稿接口契约草案 [`docs/api/openapi.yaml`](api/openapi.yaml)<br>2. 新增前端 6 位定点微板块工具 [`miniprogram/utils/plate-qty.js`](../miniprogram/utils/plate-qty.js) 与单测 [`tests/plate-qty.test.js`](../tests/plate-qty.test.js)<br>3. 完善漆工登记页多选部件与无浮点累计预览；补齐登录页与历史页基础 UI<br>4. 负责人拍板确认三项基线：ADR-007 6 位小数字符串、无有效规则允许登记（`PENDING_RULE`）、后端采用 Node.js + PostgreSQL | `plate-qty.test.js` PASS；微信开发者工具成功拉起页面 |
| **M1 PostgreSQL 16 核心仓储层替换 Mock** | 建库 DDL、内嵌 PG16 管理器、真实 PG 后端服务、彻底移除 `backend/src/mock` | 1. 编写迁移 `db/migrations/001`–`007`（身份权限、合同规则排他约束、工单证据与 PII 分离、清单结算草案、对账草案、分区事件账本与审计、双层不可变触发器与 `bpt_app` 角色）及种子 [`db/seed/dev_seed.sql`](../db/seed/dev_seed.sql)<br>2. 搭建 `backend/src/`：`config.js`、`decimal.js`、`errors.js`、`db/{index,embedded}.js`、`util/{ids,pii}.js`、`services/{authService,workRecordService}.js`、`middleware/auth.js`<br>3. 运维脚本：`backend/scripts/{dev-db,migrate,seed,ensure-partitions}.js`<br>4. 修复真实 PG16 暴露的问题：`003` 生成列改用纯日期算术规避 `date_trunc` 非 `IMMUTABLE`、`embedded.js` 规避 Windows 中文路径、`authService.js` 兼容拦截旧非 UUID Token 返回 401<br>5. 编写 37 项真实 PG16 测试（API/高并发幂等/DDL 约束/小程序客户端联调） | 37/37 PG16 实跑 PASS；本地 `dev-db` (`54329`) + `server.js` (`3000`) 实测连通 |
| **M2 历史门禁补测 `G6-LEGACY-REM-001`** | 解压原始 `钣喷通_G6首个验收包_V1.0_20261210_212937.zip` 在真实 PG 16.16 上实跑 G3→G4→G6 | 1. 暴露真实缺陷：原 `200_g6_snapshot_hash_up.sql` 中 `bpt.g6_sha256_hex` 使用 `SET search_path = pg_catalog` 遮蔽了 `public.digest`，报 `42883`<br>2. 新增最小外科修复 [`db/g6_reference/200_g6_snapshot_hash_up_v1.1.sql`](../db/g6_reference/200_g6_snapshot_hash_up_v1.1.sql)（改为 `SET search_path = pg_catalog, public`）<br>3. 归档实跑报告 [`docs/governance/G6-LEGACY-REM-001_PostgreSQL实跑验收报告_V1.0.md`](governance/G6-LEGACY-REM-001_PostgreSQL实跑验收报告_V1.0.md) 与哈希证据 [`G6-LEGACY-REM-001_runtime_evidence.json`](governance/G6-LEGACY-REM-001_runtime_evidence.json) | Python 24/24 PASS + PG 16.16 11/11 PASS + 跨语言 4/4 黄金向量字节级一致 + 回滚重装 PASS |
| **M3 第一阶段第 1 批（PRD §2.3, §5–§8.2）** | 冻结 4-Tab 导航、门店管理、合同规则版本与回溯截断、超期补录审批、待定补算、短时签名图、首页与消息中心 | 1. 新增迁移 [`db/migrations/008_stage1_store_rules_backfill.sql`](../db/migrations/008_stage1_store_rules_backfill.sql)<br>2. 新增后端服务：`storeService.js`、`contractRuleService.js`、`dashboardService.js`、`util/signUrl.js`；升级 `workRecordService.js`（3 天自然日超期补录审批、待定记录 CAS 补算、规则不一致标记）<br>3. 升级小程序为 4-Tab（`home/business/messages/profile`），新增 `stores`、`contract-rules`、`approvals`、`work-detail` 页面<br>4. 新增测试 `backend/test/stage1-batch1.test.js`（5 项） | 42/42 PG16 实跑 PASS |
| **M4 第一阶段第 2 批收口（PRD §4, §7.2, §8.3–§9）** | 员工邀请与多门店实时授权/撤权、车辆身份照/工单号兜底、已提交记录更正审批流（CAS + 旧版保留）、质量返工独立对象（0 板块 + 核实） | 1. 新增迁移 [`db/migrations/009_stage1_staff_correction_rework.sql`](../db/migrations/009_stage1_staff_correction_rework.sql)<br>2. 新增后端服务：`staffService.js`、`reworkService.js`；扩展 `authService.js`（邀请码入驻）与 `workRecordService.js`（业务员门店可见性、车辆身份兜底、更正申请与审批原子追加版本）<br>3. 新增小程序页面 `staff`、`reworks`，升级 `login`（支持邀请码）、`work-register`（车辆身份照/工单号兜底）、`work-detail`（更正申请/返工入口）、`approvals`（补录+更正双审批）<br>4. 新增测试 `backend/test/stage1-batch2.test.js`（4 项） | 46/46 PG16 实跑 PASS；`openapi.yaml` 与小程序静态校验 PASS |
| **M5 第二阶段（PRD 第 10–12 章）** | 月度施工清单（5 级互斥统计桶、不可变版本链、CAS 发布/修订、仅老板关账与授权重开）+ 4S 店结算数据（4 种修正关系、有效集合 S 守恒、明细细化余额池、漆工 403 彻底隔离） | 1. 新增迁移 [`db/migrations/010_stage2_manifest_settlement.sql`](../db/migrations/010_stage2_manifest_settlement.sql)（`manifest_version` 不可变触发器与 `bpt_app` 权限回收、`DEFERRED` 桶、`settlement_batch` 期间与施工月分离、`settlement_version` 细化余额池与 `source_key` 防重唯一索引）<br>2. 升级 `backend/src/decimal.js`（增加有符号定点十进制 `parseWireSigned`/`quantizeSigned`/`toWireSigned`）与 `miniprogram/utils/plate-qty.js`（`formatSignedDisplay2`）<br>3. 新增后端服务：`manifestService.js`、`settlementService.js`；升级 `dashboardService.js`（向老板/业务员展示 `publishedManifestTotal` 与 `effectiveSettlementTotal`，对漆工返回 `null` 并屏蔽 `SETTLEMENT` 类消息）与 `app.js`（挂载 8 个新路由）<br>4. 新增小程序原生页面 `pages/manifest`、`pages/settlement`，更新 `app.json`、`pages/business`、`pages/home`<br>5. 同步 [`docs/api/openapi.yaml`](api/openapi.yaml)（34 路径 / 38 操作），新增测试 `backend/test/stage2-manifest-settlement.test.js`（3 项）并升级 `db-constraints.test.js` / `helpers.js`<br>6. 升级运行中的本地 PG16（应用 `010`）并重启后端 API 冒烟实测通过 | 49/49 PG16 实跑 PASS；`plate-qty.test.js` PASS；15 页面静态校验 PASS |
| **M6 第三阶段（PRD 第 13–15 章 + G5/G6/G7 门禁）** | 对账计算引擎（G5 `formal_engine.py` 纯函数移植）、G6 RFC8785 JCS + SHA-256 双摘要原子链、SET-03 LIFO 回退、PRD §13.9 区间拆月与余额池迁移、PRD §13.8 X10 月度转区间、MIG-10/11 故障注入回滚验证 | 1. 新增迁移 [`db/migrations/011_stage3_reconciliation_g6.sql`](../db/migrations/011_stage3_reconciliation_g6.sql)：扩展 `005`/`006` 运行列、预置冻结规则 `BPT-CALC-G5-1.0.0-rc2`、`balance_pool_version` 追加不可变触发器与 `bpt_app` 权限回收；正式集成 `bpt.sha256_hex`、`bpt.g6_utf16_sort_key`、`bpt.g6_jcs_text`、`bpt.g6_sha256_hex`（`SET search_path = pg_catalog, bpt, public` 兼容 `pgcrypto` 在 `bpt`/`public` 两种安装位置）、`bpt.g6_snapshot_hash_record`（`P4808` 不可变触发器）、`bpt.g6_publish_snapshot` 与 `bpt.g6_verify_snapshot_chain`<br>2. 新增纯函数 G5 引擎与 G6 校验器 [`backend/src/engine/formalEngine.js`](../backend/src/engine/formalEngine.js)（BigInt 分级精确闭合、3 条冻结不变量、FIFO 分配、LIFO 回退、`U_R`/S0 守恒、X4/X6/X7/X10 与 RFC8785 双摘要）<br>3. 新增后端服务 [`backend/src/services/reconciliationService.js`](../backend/src/services/reconciliationService.js)（9 个接口：列表/建范围/详情/差异叶子/G6 发布/链回放校验/区间拆月/余额池迁移/X10 幂等转换）；更新 `app.js`、`dashboardService.js` 与 [`docs/api/openapi.yaml`](api/openapi.yaml)（42 路径 / 47 操作）<br>4. 新增小程序原生页面 [`miniprogram/pages/reconciliation/`](../miniprogram/pages/reconciliation/reconciliation.wxml) 并更新 `app.json`、`pages/business`、`pages/home`（漆工不可见 + 后端 403）<br>5. 新增测试 [`backend/test/stage3-reconciliation-g6.test.js`](../backend/test/stage3-reconciliation-g6.test.js)（4 项：Node ↔ 归档 Python `formal_engine.py` 逐字节对拍、G6 双摘要链 + SET-03 LIFO 回退、区间拆月 + MIG-10/11 触发器故障注入回滚、X10 幂等转换）并更新 `db-constraints.test.js` / `helpers.js`<br>6. 升级运行中的本地 PG16（应用 `011`）并重启后端 API 冒烟实测通过 | 53/53 PG16 实跑 PASS；Node↔Python↔PG16 跨语言双摘要零偏差 |
| **M7 第四阶段（生产就绪 + G8 发布门禁）** | 私有对象存储 S3/COS/OSS AWS SigV4 适配器、微信手机号 PII 加密绑定、生产配置强校验、审计化脱敏数据导出、Outbox `SKIP LOCKED` 异步消费者、G8 自动化预检脚本与负责人签核清单 | 1. 新增迁移 [`db/migrations/012_stage4_prod_phone_export_outbox.sql`](../db/migrations/012_stage4_prod_phone_export_outbox.sql)：`app_user` 增补手机号 PII 哈希/密文/脱敏列；新建不可变 `export_job` 表与 `bpt_app` 最小权限；扩展 `outbox_event` 重试退避与死信列及部分索引<br>2. 强化 [`backend/src/config.js`](../backend/src/config.js) 与 [`backend/.env.example`](../backend/.env.example)（生产态强校验 ≥32 字节密钥、禁止 `MOCK_WX_LOGIN=true`、强制 `STORAGE_DRIVER=s3` 与微信凭证）<br>3. 新增纯 Node.js AWS SigV4 对象存储适配器 [`backend/src/storage/objectStorage.js`](../backend/src/storage/objectStorage.js)（兼容 COS/OSS/MinIO/S3，`PUT`/`DELETE`/短时预签名 `GET`；`app.js` 在 `s3` 模式下对签名照片读请求返回 `302` 直链私有桶）<br>4. 升级 [`backend/src/util/pii.js`](../backend/src/util/pii.js)（增加手机号/车牌/VIN 脱敏工具）、[`backend/src/services/authService.js`](../backend/src/services/authService.js)（`POST /v1/auth/wx-phone` 与 `GET /v1/me` `phoneMasked`）及 [`miniprogram/pages/profile/`](../miniprogram/pages/profile/profile.wxml)（微信原生 `open-type="getPhoneNumber"` 授权按钮）<br>5. 新增 [`backend/src/services/exportService.js`](../backend/src/services/exportService.js)（4 类脱敏导出 + 防 CSV 注入 + 漆工 403 + 仅老板附原因导明文 + SHA-256 留痕）、[`backend/src/workers/outboxWorker.js`](../backend/src/workers/outboxWorker.js) + [`backend/scripts/outbox-worker.js`](../backend/scripts/outbox-worker.js)（`FOR UPDATE SKIP LOCKED` 并发消费、指数退避、死信 `FAILED`、老板运维重入队）与 `openapi.yaml`（46 路径 / 52 操作）<br>6. 新增 G8 自动化预检 [`backend/scripts/g8-preflight.js`](../backend/scripts/g8-preflight.js)（`npm.cmd run gate:g8`）与签核控制单 [`docs/governance/G8_发布门禁与签核清单_V1.0.md`](governance/G8_发布门禁与签核清单_V1.0.md)<br>7. 新增 [`backend/test/stage4-prod-readiness.test.js`](../backend/test/stage4-prod-readiness.test.js)（4 项），本地 PG16 应用 `012` + 预建 `2027_01..03` 分区 + 实跑 `gate:g8` 工程项全部 PASS | 57/57 PG16 实跑 PASS；`gate:g8` 工程门禁 6/6 PASS |
| **M8 交付增强包（导出页 + 生产部署套件 + 全链路演示脚本）** | 补齐小程序“数据导出与审计”原生页、交付 Docker/Nginx/systemd 上云部署套件、编写并执行本地全链路仿真演示脚本 | 1. 新增小程序第 17 个原生页 [`miniprogram/pages/exports/`](../miniprogram/pages/exports/exports.wxml)（按角色隔离导出类型、CSV/JSON、老板明文原因开关、一键复制与 SHA-256 历史列表），同步注册 `app.json` 与 `pages/business`<br>2. 新增生产部署套件 `deploy/`：[`Dockerfile`](../deploy/Dockerfile)（`node:20-alpine` 非 root + 健康检查）、[`docker-compose.prod.yml`](../deploy/docker-compose.prod.yml)（API + Outbox Worker + Nginx + 可选本地 PG16 profile）、[`nginx/bpt.conf`](../deploy/nginx/bpt.conf)（TLS 1.2/1.3 + 12MB 上传）、[`systemd/`](../deploy/systemd/bpt-api.service)（含每月 10 日自动建分区定时器）与保姆级 [`DEPLOY_GUIDE.md`](../deploy/DEPLOY_GUIDE.md)<br>3. 新增幂等全链路演示灌库脚本 [`backend/scripts/seed-demo.js`](../backend/scripts/seed-demo.js)（`npm.cmd run db:demo`，生产态自动拒跑），已向本地开发库灌入 2026-12 完整闭环演示数据（正式 R=`8.416668`、4S 结算 S=`7.500000`[含细化余额池 `3.50`]、对账 G6 链 V1→V2 `E=1.50/P=0.92/N=0.00` 且链校验 `PASS`、待审补录与返工各就位） | 17 页面静态校验 PASS；`docker-compose.prod.yml` YAML PASS；`db:demo` 连续双跑幂等 PASS；57/57 PG16 回归 PASS |
| **M9 微信云托管免备案极速体验适配与实网部署上线** | 支持微信云托管 `wx.cloud.callContainer` 免域名免备案直连、原生 `x-wx-openid` 鉴权、JSON base64 照片上传、空库一次性老板创世激活，并已完成真实云端实网部署与测试号云端体验数据灌库 | 1. 升级 [`miniprogram/app.js`](../miniprogram/app.js)、[`miniprogram/project.config.json`](../miniprogram/project.config.json)、[`miniprogram/utils/request.js`](../miniprogram/utils/request.js) 与 [`miniprogram/pages/login/login.js`](../miniprogram/pages/login/login.js)（允许 0 门店创世老板首次登录建店；当前临时指向测试号 `wxe15a03c2464cd9d9` + 云托管 HTTPS 测试域名供真机预览，切换正式小程序时改为 `transport: 'cloudrun'` + `devMock: false`）<br>2. 升级 [`backend/src/config.js`](../backend/src/config.js)、[`authService.js`](../backend/src/services/authService.js)、[`app.js`](../backend/src/app.js)、[`db/index.js`](../backend/src/db/index.js) 与 [`server.js`](../backend/src/server.js)：支持 `TRUST_WX_CLOUDRUN_OPENID=true`（免 `AppSecret`）、`fileBase64` JSON 照片上传、云库 15s 冷唤醒超时、`AUTO_MIGRATE_ON_BOOT=true` 与 `BOOTSTRAP_INVITE_CODE` 空库一次性创世激活（自动预置 14 项标准部件）<br>3. 实网部署：免费云 PostgreSQL 16（Neon 新加坡 `bpt-demo`）+ 微信云托管 **`express-6dwy-004`**（端口 `3000`），容器自动完成 `001`–`012` 建表与分区，HTTPS `/healthz` 返回 `200 {"ok":true,"db":true}`；云端已初始化两家门店、合同规则、施工记录补算、已发布清单 V2（`R=4.333334`）、4S 结算（`S=3.800000`）与 G6 双摘要链 V1→V2（`E=0.80/P=0.53/N=0.00`，`g6_verify_snapshot_chain` 返回 `PASS`）<br>4. 交付 [`deploy/WECHAT_CLOUDRUN_GUIDE.md`](../deploy/WECHAT_CLOUDRUN_GUIDE.md) | 59/59 PG16 实跑 PASS；**微信云托管 `express-6dwy-004` + Neon PG16 实网全链路 PASS** |
| **M10 合同规则体验升级 + 租户自定义部件库 + G8 预检修复** | 修复 `G8-MP-01` 注释误判缺陷；补齐租户自定义施工部件新增/编辑/软停用全链路（PRD §6.2 仅停用不删除）；升级合同规则页版本自动继承、版本明细展开与可编辑合同项目/参考单价 | 1. 修复 [`backend/scripts/g8-preflight.js`](../backend/scripts/g8-preflight.js)（`stripJsComments` + `inspectMiniprogramAppJs` 剥离 `//` 与 `/* */` 注释同时保留 `'https://...'` 字面量，彻底消除注释中 `devMock: false` 造成的 `G8-MP-01` 假阳性）<br>2. 扩展 [`backend/src/services/contractRuleService.js`](../backend/src/services/contractRuleService.js)、[`backend/src/app.js`](../backend/src/app.js) 与 [`docs/api/openapi.yaml`](api/openapi.yaml)（47 路径 / 54 操作）：`GET /v1/parts` 支持 `?includeInactive=true`（返回 `sortNo`/`status`/`isCustom`）、新增仅老板 `POST /v1/parts`（重名 409 防呆 + 审计）与 `PATCH /v1/parts/:partId`（编辑/软停用 `INACTIVE`、系统标准部件 403 保护、严禁物理删除），并支持同 `projectCode` 发新版时同步更新合同项目名与条款号<br>3. 全面升级 [`miniprogram/pages/contract-rules/contract-rules.{js,wxml,wxss}`](../miniprogram/pages/contract-rules/contract-rules.wxml)：① 发布新版自动继承当前最新规则版本（未启用部件默认关闭、6 位精度原样保留不截断），并支持点击任意历史版本「以此新建」；② 版本列表默认展开最新版并支持逐条折叠查看全部部件/板块数/精确 6 位值/特殊小件标识；③ 支持编辑合同项目名、项目编码、条款号、内部参考单价及单部件「特殊小件·必拍」开关；④ 内置「自定义部件库管理」面板，老板可随时新增/停用/重启用自定义计件，新增后立即热合并到当前草稿并同步至漆工登记页<br>4. 新增 2 项真实 PG16 实测（[`backend/test/stage4-prod-readiness.test.js`](../backend/test/stage4-prod-readiness.test.js)），重打 [`deploy/bpt-cloudrun-release.zip`](../deploy/bpt-cloudrun-release.zip) 并全量发布上线至微信云托管 **`express-6dwy-005`**（100% 流量、端口 `3000`、公网测试域名已续期）；在真机/小程序端直连 `express-6dwy-005` 实网联调时顺带揪出并修复了两处前端运行时缺陷：① [`contract-rules.js`](../miniprogram/pages/contract-rules/contract-rules.js) 改用真实存在的 `session.getProfile()` + `/v1/me` 回源；② [`work-register.js`](../miniprogram/pages/work-register/work-register.js) 修复历史遗留解包缺陷（正确解包 `response.data.items`） | **61/61 PG16 实跑 PASS**；`plate-qty.test.js` PASS；17 页面静态校验与微信开发者工具真编译打包 PASS；**小程序原生代码直连微信云托管 `express-6dwy-005` 全流程联调 PASS**（`mock-owner` 新增「前轮眉」+ 软停用「后扰流板_停用实测」+ 继承发布 V2 → `mock-painter` 登记页同步显示「前轮眉 0.50」） |
| **M11 正式小程序体验版切换与自有微信云托管上线** | 为正式小程序 `wx795000681cbaa52f` 独立开通微信云托管并部署 `bpt-api-001`（规避跨主体资源复用限制），切换小程序为原生 `cloudrun` 免备案专线并上传体验版 `1.0.0` | 1. 实网部署：在正式小程序 `wx795000681cbaa52f` 下开通微信云托管环境 **`prod-d1g2wwp6n887ebf5c`**（免费额度 `runwxfree`，按量付费最小副本 `0`），上传 [`deploy/bpt-cloudrun-release.zip`](../deploy/bpt-cloudrun-release.zip) 部署服务 **`bpt-api`** 版本 **`bpt-api-001`**（端口 `3000`，复用免费 Neon PostgreSQL 16，保留相同默认开发 `PII_KEY` 保障历史密文车牌兼容），运行日志确认自动迁移与 `PostgreSQL 连接正常`<br>2. 切换 [`miniprogram/project.config.json`](../miniprogram/project.config.json) 为 `appid: "wx795000681cbaa52f"`，升级 [`miniprogram/app.js`](../miniprogram/app.js) 为 `transport: 'cloudrun'`、`cloudEnvId: 'prod-d1g2wwp6n887ebf5c'`、`cloudServiceName: 'bpt-api'`（真机体验版免备案、免开调试直连）<br>3. 升级 [`miniprogram/utils/request.js`](../miniprogram/utils/request.js) 默认请求超时至 `30000ms`（适配云托管 `0→1` 副本与 Neon 冷唤醒），并升级 [`miniprogram/pages/login/login.{js,wxml,wxss}`](../miniprogram/pages/login/login.wxml) 在体验模式下提供「老板 / 业务员 / 漆工」一键角色切换按钮（默认 `mock-owner`）<br>4. 通过本机微信开发者工具 CLI 成功上传正式小程序开发版本 **`1.0.0`**（包体 `182.4 KB`） | 17 页面静态校验 PASS；**`bpt-api-001` 云端状态 `服务正常` + Neon PG16 连通 PASS**；**微信开发者工具 CLI 上传 `wx795000681cbaa52f` v1.0.0 PASS** |
| **M12 平台开发者只读脱敏运营看板 + 云托管体验态登录修复** | 新增仅平台开发者白名单可见的多租户活跃度与功能使用看板（严禁暴露任何车牌/VIN/手机号/单价明文）；修复云托管体验态下 `x-wx-openid` 劫持 `mock-*` 登录码的隐患 | 1. 升级 [`backend/src/config.js`](../backend/src/config.js) 与 [`backend/.env.example`](../backend/.env.example) 增加 `PLATFORM_ADMIN_OPENIDS` 白名单配置（支持微信 OpenID、`mock-xxx` 或 `sha256:<64位>`）；升级 [`backend/src/services/authService.js`](../backend/src/services/authService.js)：`loadUserContext` 实时计算 `isPlatformAdmin` 并暴露于 `GET /v1/me`，支持 `mock-platform-admin`，同时修复 `MOCK_WX_LOGIN=true` 时 `mock-*` 码优先于云托管 `x-wx-openid` 的登录顺序<br>2. 新增 [`backend/src/services/platformService.js`](../backend/src/services/platformService.js) 并挂载 `GET /v1/platform/usage`（[`backend/src/app.js`](../backend/src/app.js)、[`docs/api/openapi.yaml`](api/openapi.yaml) 48 路径 / 55 操作）：全平台汇总（总老板数、7 天活跃、门店数、人数、单量、Outbox 健康）+ 按老板/租户拆分的活跃状态、员工构成、自定义部件/规则/单量/待定单与 7 项功能使用徽章，严格 403 拦截非白名单账号并写入 `PLATFORM_USAGE_VIEW` 审计日志<br>3. 新增小程序第 18 个原生页面 [`miniprogram/pages/platform-ops/`](../miniprogram/pages/platform-ops/platform-ops.wxml)（支持全部/近7天活跃/待跟进筛选与下拉刷新），在 [`miniprogram/pages/profile/`](../miniprogram/pages/profile/profile.wxml) 仅当 `profile.isPlatformAdmin===true` 时展示入口卡片（并顺手修复 `profile.js` 绑定手机号缓存键为 `session.saveProfile`）<br>4. 新增 PG16 实测用例，重打 [`deploy/bpt-cloudrun-release.zip`](../deploy/bpt-cloudrun-release.zip) 并全量发布上线至微信云托管 **`bpt-api-002`**，同时通过微信开发者工具 CLI 上传正式小程序版本 **`1.0.1`**（`193.0 KB`） | **62/62 PG16 实跑 PASS**；18 页面静态校验 PASS；OpenAPI 48 路径 / 55 操作 PASS；**微信云托管 `bpt-api-002`（`服务正常`）+ 小程序 `1.0.1` 上传 PASS** |
| **M13 GPT 交叉体检 P0/P1 真机专项修复与发布** | 彻底根治 GPT 交叉体检揪出的 3 个云托管真机 P0 阻断缺陷（大图 JSON 大小限制、`callContainer` `PATCH` 兼容、详情页照片 `127.0.0.1` 预览），同步修复冷启动超时上限、切日期/切月竞态、合同生效版本继承、清单计数去重、登出清缓存与对账异常提示 | 1. 升级 [`backend/src/app.js`](../backend/src/app.js)：① 增加 `X-HTTP-Method-Override` 中间件兼容云托管 `PATCH`；② 照片上传路由跳过全局 `256kb` JSON 解析器直通 `15mb`，并支持 `uploadId`/`chunkIndex`/`totalChunks` 多片 Base64 重组落库（5 分钟 TTL + 10MB 上限防滥用）；③ `GET /v1/evidence-photos/:photoId` 支持 `?format=base64` 返回 JSON 供 `callContainer` 安全回读<br>2. 升级 [`miniprogram/utils/request.js`](../miniprogram/utils/request.js) 与 [`session.js`](../miniprogram/utils/session.js)：`cloudrun` 下 `PATCH` 自动走 `POST + X-HTTP-Method-Override`、`timeout` 严格封顶 `15000ms` + GET/登录冷启动失败自动重试 1 次、照片上传自动压缩（`wx.compressImage`）+ 60KB 自动分片上传、新增 `resolvePhotoDisplayUrl` 通过 `callContainer` 落盘本地临时图彻底消除 `127.0.0.1`、401/登出全量清理 `globalData.profile` 与门店缓存<br>3. 升级 [`work-detail.js`](../miniprogram/pages/work-detail/work-detail.js)（异步解析展示图）、[`work-register.js`](../miniprogram/pages/work-register/work-register.js)（`_partsReqSeq` 防切日期过期响应）、[`work-history.js`](../miniprogram/pages/work-history/work-history.js)（接收 `month` 参数 + `page=1` 抢占旧请求）、[`home.wxml`](../miniprogram/pages/home/home.wxml)（明确「已算板块」口径并带 `month` 跳待定列表）、[`contract-rules.{js,wxml}`](../miniprogram/pages/contract-rules/contract-rules.js)（按生效日期挑选当前生效版本继承 + 显示「当前生效/待生效/历史版本」标签）、[`reconciliation.wxml`](../miniprogram/pages/reconciliation/reconciliation.wxml)（展示 `candidateError`）与 [`platformService.js`](../backend/src/services/platformService.js)（清单计数改 `COUNT(DISTINCT manifest_id)` 去重）<br>4. 新增云托管真机 P0 专项 PG16 实测，重打 [`deploy/bpt-cloudrun-release.zip`](../deploy/bpt-cloudrun-release.zip) 发布 **`bpt-api-003`** 并通过开发者工具上传正式小程序 **`1.0.2`** | **63/63 PG16 实跑 PASS**；`plate-qty.test.js` PASS；18 页面静态校验 PASS；**微信云托管 `bpt-api-003` + 小程序 `1.0.2` 发布 PASS** |
| **M14 云托管 0→1 冷启动无感优化** | 针对云托管最小副本 `0` 休眠后 ~30s 冷启动触发 `callContainer 15000ms` 超时的问题，落地后端非阻塞秒启端口 + 小程序启动静默预热 + 45 秒三轮自动重试 + 中文唤醒提示 | 1. 升级 [`backend/src/server.js`](../backend/src/server.js)：优先立即监听 `3000` 端口让云托管健康探针毫秒级通过，`AUTO_MIGRATE_ON_BOOT` 迁移与分区预建改为监听后后台幂等异步执行<br>2. 升级 [`miniprogram/app.js`](../miniprogram/app.js)：`onLaunch` 时静默向 `/healthz` 发起预热请求提前唤醒云端容器<br>3. 升级 [`miniprogram/utils/request.js`](../miniprogram/utils/request.js) 与 [`miniprogram/pages/login/login.{js,wxml}`](../miniprogram/pages/login/login.js)：`cloudrun` 冷启动超时自动重试增至最多 2 次（`15s × 3 = 45s` 覆盖 30s 冷启，支持 GET / 登录 / 幂等写请求），超 3 秒显示中文「首次唤醒云端服务，请稍候…」，异常提示改为友好中文<br>4. 重打 [`deploy/bpt-cloudrun-release.zip`](../deploy/bpt-cloudrun-release.zip) 发布 **`bpt-api-004`**，上传正式小程序 **`1.0.3`**（`198.7 KB`）；随后在微信云托管 `bpt-api` 服务设置中补齐与 Neon 库加密车牌一致的 `PII_KEY` 与 `JWT_SECRET` 并滚出 **`bpt-api-005`**（消除 AES-GCM 解密 `Unsupported state` 500 报错，密钥不入库） | **63/63 PG16 实跑 PASS**；`plate-qty.test.js` PASS；18 页面静态校验 PASS；**微信云托管 `bpt-api-005` + 小程序 `1.0.3` 实网运行正常** |
| **M15 三角色 PDF 操作说明书与老板产品宣传手册交付（V1.1 大字舒朗易读版）** | 按真实线上小程序 `1.0.3` 界面与权限矩阵，编制三角色独立 PDF 操作说明书及面向 4S 店钣喷老板的 PDF 产品宣传手册，并按手机微信直读体验全面升级为 16px 大字多页舒朗版 | 新增 `docs/manuals/`（共 4 份 V1.1 大字舒朗多页 A4 PDF，适配微信手机直接阅读与打印）：<br>1. [`钣喷通产品宣传手册_老板专享版.pdf`](manuals/钣喷通产品宣传手册_老板专享版.pdf)（**7 页 A4**：全幅封面 + 5 大漏钱痛点 + 核心武器 1–2 + 核心武器 3–4 + 用前/用后对比 + 三类岗位 + 数据安全与扫码体验）<br>2. [`钣喷通操作使用说明书_经销商老板版.pdf`](manuals/钣喷通操作使用说明书_经销商老板版.pdf)（**5 页 A4**：角色定位与菜单 + 开店 3 步准备[含自定义部件库/合同规则] + 团队 8 位邀请码与日常审批 + 月底清单/4S 结算/G6 对账/导出 4 步闭环 + FAQ）<br>3. [`钣喷通操作使用说明书_业务员版.pdf`](manuals/钣喷通操作使用说明书_业务员版.pdf)（**5 页 A4**：角色定位与可操作权限 + 权限边界/入驻与每日盯单 + 错单更正申请与质量返工 + 月底清单预检/4S 结算 5 种关系/对账配合 + FAQ）<br>4. [`钣喷通操作使用说明书_漆工师傅版.pdf`](manuals/钣喷通操作使用说明书_漆工师傅版.pdf)（**4 页 A4**：大字极简车间版：一句话看懂与首次登录 + 30 秒 5 步作业登记整页呈现[含特殊小件必拍规范] + 查自己板块与错单返工 + 5 个高频 FAQ） | 4 份 PDF 均经视觉逐页核验（7 / 5 / 5 / 4 页），字号舒朗（正文 ~16px）、分页均衡无孤页、无乱码与截断 |
| **M16 多老板独立开户（老板开通码）+ 登录页真实微信/演示沙箱双通道分流** | 彻底解决体验期多老板共用 `mock-owner` 公共账本串账问题：登录页主通道改为真实微信登录、副通道保留公共演示沙箱，同时在开发者看板新增「签发 8 位老板开通码」让每个真老板拥有完全隔离的 0 数据独立租户 | 1. 新增顺延迁移 [`db/migrations/013_stage5_owner_onboarding.sql`](../db/migrations/013_stage5_owner_onboarding.sql)（`owner_onboarding_code` 表与 `bpt_app` 最小权限）<br>2. 升级 [`backend/src/services/platformService.js`](../backend/src/services/platformService.js)、[`authService.js`](../backend/src/services/authService.js)、[`app.js`](../backend/src/app.js) 与 [`docs/api/openapi.yaml`](api/openapi.yaml)（50 路径 / 58 操作）：新增仅平台开发者白名单可调用的 `GET/POST /v1/platform/onboarding-codes` 与 `POST .../revoke`；`POST /v1/auth/wx-login` 支持用 `OBxxxxxx` 一次性开通码为真实微信创建全新独立租户（0 门店/0 记录 + 14 标准部件、防重复使用/防跨租户串账、已用后再次登录免输码）；`GET /v1/me` 新增返回 `tenantId`、`tenantName` 与本人 `accountKey`<br>3. 升级小程序页面：① [`login.{wxml,js,wxss}`](../miniprogram/pages/login/login.wxml) 主通道「微信一键登录」改走真实微信 + 开通码/邀请码，下方独立「公共演示沙箱」卡片提供老板/业务员/漆工参观体验，连点顶部“钣”字 5 次可展开开发者快捷通道；② [`platform-ops.{wxml,js,wxss}`](../miniprogram/pages/platform-ops/platform-ops.wxml) 新增「新老板独立开户」签发/一键复制发微信话术/列表撤销面板；③ [`home.{wxml,js,wxss}`](../miniprogram/pages/home/home.wxml) 与 [`profile.{wxml,js}`](../miniprogram/pages/profile/profile.wxml) 展示老板公司名、新开户 0 门店首步建店引导卡片及 5 连点姓名复制自身白名单标识<br>4. 排雷记录：Windows `Compress-Archive` 生成的 ZIP 含反斜杠 `\` 会导致微信云托管 Linux `unzip` 构建失败（`bpt-api-006`）；改用 Python `zipfile` 生成纯 POSIX `/` 路径压缩包并补齐 `Dockerfile` 依赖的 `docs/api/openapi.yaml` 与 `miniprogram/app.js` 后，成功发布 **`bpt-api-007`**（`服务正常`，100% 流量），并上传正式小程序 **`1.0.4`**（`212.7 KB`） | **64/64 PG16 实跑 PASS**；18 页面静态校验与 OpenAPI 50 路径 / 58 操作 PASS；**微信云托管 `bpt-api-007`（`服务正常`）+ 小程序 `1.0.4` 上传 PASS** |
| **M17 GitHub 仓库初始化与全量代码/资料归档上云** | 初始化本地 Git 仓库并安全推送全部代码、SQL、部署套件、文档/PDF 及 4 个历史 `.zip` 归档包至 GitHub 公开仓库 | 1. 新增根目录 [`.gitignore`](../.gitignore)：自动排除 `backend/node_modules/`、`backend/.uploads/`、`.env`、`miniprogram/project.private.config.json`、`deploy/bpt-cloudrun-release.zip` 及同目录下的 7 个无关汽车视频文件夹<br>2. 上云前执行全目录敏感信息扫描（零明文数据库密码、密钥或 Token 泄露），初始化 `main` 分支并创建 GitHub 仓库 [`mxl313915-gif/banpentong-miniprogram`](https://github.com/mxl313915-gif/banpentong-miniprogram) 完成全量推送（含根目录 4 个历史归档包） | 远端仓库 `main` 分支目录校验通过，全量文件完整落库 |

---

## 2. 系统架构与完整目录结构

本项目采用**模块化单体 + PostgreSQL 16 单事务库 + 事务 Outbox**架构（设计基线见 `BPT-TECH-ARCH-DB-001`）：

```text
钣喷通小程序/
├── db/
│   ├── migrations/                                # 顺延只增不改（当前 001–012）
│   │   ├── 001_foundation_identity.sql            # 扩展、plate_qty 域、租户/用户/门店/授权/会话
│   │   ├── 002_contract_rules.sql                 # 合同项目、规则不可变版本、部件与排他映射
│   │   ├── 003_work_evidence.sql                  # 车辆(PII分离)、工单与版本、证据、更正/返工、幂等表
│   │   ├── 004_manifest_settlement.sql            # 月度清单与 4S 结算主表
│   │   ├── 005_reconciliation.sql                 # 对账/余额池/差异/分配基础表（011 已补齐运行列）
│   │   ├── 006_ledger_infra.sql                   # 业务事件账本(月分区)、快照、校验、Outbox、审计(月分区)
│   │   ├── 007_immutability_roles.sql             # 不可变触发器、幂等保护触发器、bpt_app 角色权限
│   │   ├── 008_stage1_store_rules_backfill.sql    # 门店扩展、规则回溯截断、超期补录审批、部件版本链
│   │   ├── 009_stage1_staff_correction_rework.sql # 员工邀请、车辆身份兜底、更正审批、返工独立对象
│   │   ├── 010_stage2_manifest_settlement.sql     # 清单不可变与互斥桶扩展、4S 结算有效集合与余额池
│   │   ├── 011_stage3_reconciliation_g6.sql       # G5 对账扩展、balance_pool 不可变、G6 双摘要与链校验函数
│   │   └── 012_stage4_prod_phone_export_outbox.sql# 手机号 PII 加密列、不可变 export_job、Outbox 重试/死信列
│   ├── g6_reference/
│   │   └── 200_g6_snapshot_hash_up_v1.1.sql       # G6 双摘要修复版独立参考 SQL
│   └── seed/
│       └── dev_seed.sql                           # 本地开发/测试种子数据（禁止用于生产）
├── backend/
│   ├── scripts/
│   │   ├── dev-db.js                              # 本地持久化内嵌 PostgreSQL 16（端口 54329）
│   │   ├── migrate.js                             # 对 DATABASE_URL 执行幂等迁移
│   │   ├── seed.js                                # 导入开发种子（生产环境默认拒绝）
│   │   ├── seed-demo.js                           # 本地全链路仿真演示数据脚本（db:demo，生产拒绝）
│   │   ├── ensure-partitions.js                   # 预建 business_event / audit_log 按月分区
│   │   ├── outbox-worker.js                       # 独立 Outbox 异步消费者 CLI（worker:outbox）
│   │   └── g8-preflight.js                        # G8 发布门禁自动化预检（gate:g8 [-- --strict]）
│   ├── src/
│   │   ├── config.js                              # 环境变量读取与生产强校验（密钥/微信/S3）
│   │   ├── decimal.js                             # BigInt 微板块有符号/无符号精确十进制（ADR-007）
│   │   ├── errors.js                              # 统一业务错误码（AppError / E）
│   │   ├── app.js / server.js                     # Express 56 路由挂载（55 个 /v1/* + /healthz）、上传、健康检查与优雅关闭
│   │   ├── db/{index.js, embedded.js}             # pg 连接池、search_path、迁移器、withTx、内嵌 PG16
│   │   ├── engine/formalEngine.js                 # G5 纯函数计算引擎 + G6 RFC8785 JCS/SHA-256 双摘要
│   │   ├── storage/objectStorage.js               # 可插拔私有对象存储（local / s3 AWS SigV4）
│   │   ├── workers/outboxWorker.js                # SKIP LOCKED 异步 Outbox 消费者与运维接口
│   │   ├── middleware/auth.js                     # 统一错误处理（不向客户端泄露 SQL/内部栈）
│   │   ├── util/{ids.js, pii.js, signUrl.js}      # UUIDv7；PII HMAC+AES-GCM+脱敏；短时 HMAC 签名
│   │   └── services/                              # 12 个领域服务模块
│   │       ├── authService.js                     # 微信/Mock/邀请码登录、手机号绑定、Refresh 轮换、实时权限与开发者白名单
│   │       ├── storeService.js                    # 门店管理（仅老板建/改）
│   │       ├── staffService.js                    # 员工邀请码、多门店授权/即时撤权、停用/启用
│   │       ├── contractRuleService.js             # 标准+自定义部件库管理、合同规则版本发布与回溯截断
│   │       ├── workRecordService.js               # 部件查规则、单事务幂等登记、超期补录、待定补算、更正审批
│   │       ├── reworkService.js                   # 质量返工独立对象登记与老板核实（0 板块）
│   │       ├── manifestService.js                 # 月度施工清单 5 级互斥桶、不可变发布、关账与授权重开
│   │       ├── settlementService.js               # 4S 店结算 4 种修正关系、有效集合 S 守恒与余额池
│   │       ├── reconciliationService.js           # 对账范围、G5/FIFO/LIFO、G6 快照链、拆月/迁移/X10 转换
│   │       ├── exportService.js                   # 审计化脱敏数据导出（CSV/JSON、防注入、SHA-256 留痕）
│   │       ├── platformService.js                 # 平台开发者只读脱敏多租户活跃度与功能使用看板
│   │       └── dashboardService.js                # 首页经营概况（含角色隔离）与四类消息中心
│   └── test/                                      # 9 个测试文件，共 63 项真实 PostgreSQL 16 实测
│       ├── helpers.js                             # 独立临时 PG16 + Express 脚手架
│       ├── api.test.js                            # 核心鉴权/部件/登记/幂等/权限（13 项）
│       ├── concurrency.test.js                    # 高并发幂等/故障注入回滚/Refresh 锁/建号防重（9 项）
│       ├── db-constraints.test.js                 # 12 迁移/域精度/排他/外键/触发器/分区/bpt_app（14 项）
│       ├── miniprogram-client.test.js             # 小程序 request.js/session.js 对接真实后端（1 项）
│       ├── stage1-batch1.test.js                  # 门店/规则截断/待定补算/3天补录/签名图/消息（5 项）
│       ├── stage1-batch2.test.js                  # 员工邀请撤权/身份照兜底/更正审批/质量返工（4 项）
│       ├── stage2-manifest-settlement.test.js     # 月度清单互斥桶+关账重开 / 4S 结算 4 修正+隔离（3 项）
│       ├── stage3-reconciliation-g6.test.js       # G5 跨语言对拍/G6 双摘要链+SET-03/拆月+MIG-10/11/X10（4 项）
│       └── stage4-prod-readiness.test.js          # S3 SigV4/手机号/导出/Outbox/云托管/创世/G8防误判/自定义部件/平台看板（9 项）
├── deploy/                                        # 生产上云部署套件（Docker + Nginx HTTPS + systemd）
│   ├── Dockerfile                                 # node:20-alpine 非 root 生产镜像与健康探活
│   ├── docker-compose.prod.yml                    # API + Outbox Worker + Nginx + 可选 PG16 profile
│   ├── nginx/bpt.conf                             # TLS 1.2/1.3 反向代理（12MB 图片上传）
│   ├── systemd/                                   # 裸机服务单元与每月 10 日自动建分区定时器
│   ├── DEPLOY_GUIDE.md                            # 云服务器 Docker / systemd 上云部署指南
│   └── WECHAT_CLOUDRUN_GUIDE.md                   # 微信云托管免域名免备案 5 步极速体验版指南
├── miniprogram/                                   # 微信小程序原生代码（17 个页面，零框架依赖）
│   ├── app.{js,json,wxss}                         # 4-Tab Bar、全局样式、apiBaseUrl/devMock
│   ├── utils/{request.js, session.js, plate-qty.js}
│   └── pages/                                     # 见第 5 节完整页面地图
├── docs/
│   ├── api/openapi.yaml                           # OpenAPI 3.0.3 契约（46 路径 / 52 接口，待签核）
│   ├── governance/                                # G6-LEGACY-REM-001 实跑报告 + G8 发布门禁与签核清单
│   └── MAINTENANCE_MANUAL.md                      # 本文档
├── tests/
│   └── plate-qty.test.js                          # 前端无符号/有符号定点十进制纯函数测试
└── 历史归档 .zip 文件（4 个只读冻结包）             # 含冻结 PRD V3.2、架构文档、G5 formal_engine.py 等
```

---

## 3. 数据库架构、迁移表与运维规范（PostgreSQL 16）

### 3.1 迁移清单（`db/migrations/`，记录表 `public.bpt_migrations`）

| 序号 | 文件 | 核心表与关键约束 |
|---|---|---|
| `001` | `001_foundation_identity.sql` | 启用 `pgcrypto`、`btree_gist`；创建 `plate_qty` / `plate_qty_signed`（`NUMERIC(24,6)`）；`tenant`、`app_user`、`tenant_member`、`store`、`permission_grant`、`auth_session` |
| `002` | `002_contract_rules.sql` | `contract_project`、`contract_rule_version`（`EXCLUDE USING gist` 防同项目有效期重叠）、`part`、`part_rule_mapping`（防同店同部件同日期重叠；特殊小件强制 `photo_required`） |
| `003` | `003_work_evidence.sql` | `vehicle`、`vehicle_identifier`（PII 哈希+密文）、`work_record`（根指针+`row_version`）、`work_record_revision`（不可变，`completion_month` 纯日期算术生成列）、`work_item`、`work_item_version`、`evidence_attachment`、`evidence_link`、`correction_request`、`rework_record`、`idempotency_record` |
| `004` | `004_manifest_settlement.sql` | `manifest`（每店每月稳定身份 + `row_version` + 延迟外键 `current_version_id`）、`manifest_version`、`manifest_item`、`settlement_batch`、`settlement_version`、`settlement_line` |
| `005` | `005_reconciliation.sql` | ⚠ **结构草案（待 Stage 3 结合 G5 `formal_engine.py` 逐条复核）**：`reconciliation_scope`、`balance_pool_version`、`current_leaf_set`、`current_ownership`、`calculation_run`、`allocation` 等 |
| `006` | `006_ledger_infra.sql` | `business_event`（按月分区 + 默认兜底分区）、`snapshot`、`validation_result`、`outbox_event`、`approval`（防无理由自审）、`audit_log`（按月分区） |
| `007` | `007_immutability_roles.sql` | `prevent_mutation()` 触发器覆盖全部版本/账本/快照/证据表；`idempotency_guard()` 触发器；创建最小权限角色 `bpt_app` 并回收追加写表 `UPDATE/DELETE` |
| `008` | `008_stage1_store_rules_backfill.sql` | 扩展 `store` 档案字段；`contract_rule_version` 增加截断标记与说明；`work_record_revision` 增加超期补录审批字段 `backfill_status`/`is_backfill`/`backfill_reason`；`work_item_version` 增加 `previous_item_version_id` |
| `009` | `009_stage1_staff_correction_rework.sql` | 新增 `staff_invitation` 邀请码表；`work_record_revision` 放宽车辆身份约束支持 `work_order_no` / `vehicle_identity_photo_id` 兜底（PRD §7.2）；`correction_request` 补充 CAS 与目标负荷；新增 `rework_item` 与 `rework_photo` 支持质量返工独立对象（PRD §9） |
| `010` | `010_stage2_manifest_settlement.sql` | `manifest_version` 补充各互斥桶计数、`change_reason`、`closed_at`/`closed_by`，**挂接 `prevent_mutation()` 触发器并从 `bpt_app` 回收 `UPDATE/DELETE`**；`manifest_item` 增加 `DEFERRED` 桶与 `bucket_reason`；`settlement_batch` 增加 `period_start`/`period_end`/`settlement_date`/`work_month`/`note`；`settlement_version` 增加 `store_id`/`version_no`/`total_qty`/`remaining_pool_qty`/`source_key`（局部唯一防重索引）/`reason`/`created_by` |
| `011` | `011_stage3_reconciliation_g6.sql` | 扩展 `005`/`006` 对账与校验运行列、预置冻结规则 `BPT-CALC-G5-1.0.0-rc2`、`balance_pool_version` 追加不可变触发器与 `bpt_app` 权限回收；创建 `bpt.sha256_hex`、`bpt.g6_utf16_sort_key`、`bpt.g6_jcs_text`、`bpt.g6_sha256_hex`（`SET search_path = pg_catalog, bpt, public`）、`bpt.g6_snapshot_hash_record`（`P4808` 不可变触发器与最小权限）、`bpt.g6_publish_snapshot`（事务锁 + 校验门禁 + 前链校验 + 双摘要原子写入）与 `bpt.g6_verify_snapshot_chain` |
| `012` | `012_stage4_prod_phone_export_outbox.sql` | `app_user` 增加手机号 PII 哈希/密文/脱敏列；新建不可变 `export_job` 审计表并限制 `bpt_app` 仅 `SELECT/INSERT`；扩展 `outbox_event` 重试退避与死信列及 `outbox_pending_retry_idx` 索引 |

### 3.2 不可变保护与最小权限角色（`bpt_app`）
- **权限层**：`bpt_app` 对版本表、账本表、快照表、`manifest_version`、`settlement_line` 等仅有 `SELECT, INSERT` 权限，尝试 `UPDATE/DELETE` 报 `42501`。
- **触发器层**：即使管理员连接，`prevent_mutation()` 也会拒绝 `UPDATE/DELETE`（报 `23001`）。
- **允许更新的表**：根指针表（`work_record`、`work_item`、`manifest` 通过 `row_version` CAS 更新）、`settlement_version`（仅更新 `is_effective` 与 `remaining_pool_qty`，原始版本与 `settlement_line` 永久保留）、审批与状态表（`approval`、`correction_request`、`rework_record`、`outbox_event`）。
- **生产账号创建示例（切勿用 `postgres` 跑应用）**：
  ```sql
  CREATE ROLE bpt_api_user LOGIN PASSWORD '替换为高强度随机密码';
  GRANT bpt_app TO bpt_api_user;
  ALTER ROLE bpt_api_user SET search_path = bpt, public;
  ```

### 3.3 按月分区周期维护与备份恢复
- **预建分区**（每月 15 日前定时执行，避免数据落入 `*_default` 后无法直接建该月分区）：
  ```powershell
  cd backend
  $env:DATABASE_URL="postgres://admin:password@host:5432/bpt"
  npm.cmd run db:partitions
  # 或指定提前建 6 个月：node scripts/ensure-partitions.js --months=6
  ```
- **备份与恢复**：每日 `pg_dump -Fc` + 生产 WAL/PITR（保留 ≥ 30 天），**`PII_KEY` 必须与数据库分开安全托管**，否则密文车牌/VIN 无法解密。

---

## 4. REST API 完整索引与权限矩阵（共 55 个 `/v1/*` 接口 + `/healthz`）

权威契约见 [`docs/api/openapi.yaml`](api/openapi.yaml)，路由挂载见 [`backend/src/app.js`](../backend/src/app.js)。统一响应格式：`{ success: true, data: ... }`；错误格式：`{ success: false, code: 'ERROR_CODE', message: '...' }`。

| 模块 | Method & Path | 角色权限 | 核心机制与业务说明 |
|---|---|---|---|
| **健康** | `GET /healthz` | 公开 | 执行 `SELECT 1` 探活，返回 `{ ok: true, db: true }` |
| **鉴权** | `POST /v1/auth/wx-login` | 公开 | 微信/Mock 登录，支持可选 `inviteCode` 凭邀请码入驻 |
| | `POST /v1/auth/wx-phone` | 登录 | 微信小程序手机号授权绑定（`getuserphonenumber`，PII 哈希+AES-GCM 加密，仅回显 `phoneMasked`） |
| | `POST /v1/auth/refresh` | 公开 | `FOR UPDATE` 行锁串行化轮换；旧 Token 重放立即吊销整族会话 |
| | `POST /v1/auth/logout` | 公开 | 吊销当前 Refresh Token |
| | `GET /v1/me` | 登录 | 实时查库返回 `userId`、`name`、`roles`、`stores`（撤权秒级生效） |
| **概况与消息** | `GET /v1/dashboard` | 登录 | 按角色范围聚合本月板块数；`publishedManifestTotal`(R) 与 `effectiveSettlementTotal`(S) **仅老板/业务员可见，漆工固定返回 `null`** |
| | `GET /v1/messages` | 登录 | 从 `outbox_event` 投影四类消息（`WORK/MATERIAL/SETTLEMENT/SYSTEM`）；**对漆工自动过滤全部 `SETTLEMENT` 类消息** |
| **员工权限** | `GET /v1/staff` | 老板 | 查看本租户员工列表、多门店授权与有效邀请码 |
| | `POST /v1/staff/invitations` | 老板 | 生成 8 位一次性邀请码（指定 `SALESPERSON`/`PAINTER` 与门店列表） |
| | `POST /v1/staff/invitations/:id/revoke` | 老板 | 撤销未使用邀请码 |
| | `PUT /v1/staff/:userId/stores` | 老板 | 更新员工多门店权限（即时生效并写审计） |
| | `PATCH /v1/staff/:userId/status` | 老板 | 停用/启用成员（停用后访问即 401） |
| **门店与合同规则** | `GET /v1/stores` | 登录 | 老板看全部门店，员工仅看已授权门店 |
| | `POST /v1/stores` | 老板 | 新建合作门店并自动授权老板 |
| | `PATCH /v1/stores/:storeId` | 老板 | 更新门店档案与合作模式 |
| | `GET /v1/parts` | 登录 | 查询公共标准部件（14 项）与本租户自定义部件；老板可传 `?includeInactive=true` 查看已停用项 |
| | `POST /v1/parts` | 老板 | 新增本租户自定义施工部件（重名 409 防呆 + 审计留痕；新增后立即可用于规则配置与作业登记） |
| | `PATCH /v1/parts/:partId` | 老板 | 编辑或软停用/重新启用自定义部件（PRD §6.2 历史使用后仅停用、严禁物理删除；系统标准部件 403 保护） |
| | `GET /v1/stores/:storeId/contract-rules` | 老板/授权员工 | 查看门店合同项目及历史不可变规则版本 |
| | `POST /v1/stores/:storeId/contract-rules` | 老板 | 发布新不可变规则版本；支持回溯截断原开放区间（PRD §6.5），**不自动重算历史记录** |
| | `GET /v1/stores/:storeId/work-record/parts` | 老板/授权员工 | 按 `effectiveDate` 返回各部件命中规则（6 位板块数 + `isSpecial`）或 `NO_EFFECTIVE_RULE` |
| **证据照片** | `POST /v1/stores/:storeId/evidence-photos` | 老板/授权员工 | 上传 JPEG/PNG/WebP/HEIC（落 `UPLOAD_DIR` + `evidence_attachment` + SHA-256） |
| | `GET /v1/evidence-photos/:photoId` | 签名验证 | 校验短时 HMAC 签名 `exp` + `sig`（防盗链/防篡改） |
| **施工登记与更正** | `POST /v1/work-records` | 老板/授权员工 | 单事务幂等登记（`idempotencyKey`）；服务端重算 6 位板块数；支持 `PENDING_RULE`、特殊小件必传图、车辆身份照/工单号兜底（§7.2）、超 3 自然日自动转超期补录审批（§8.1） |
| | `GET /v1/work-records` | 登录 | 漆工仅看本人；业务员看授权门店全部；老板看全租户；支持月份/门店/状态筛选与分页 |
| | `GET /v1/work-records/:id` | 越权 404 | 返回当前版本、有效部件、带短时签名 URL 的照片、历史版本链、规则不一致标记 |
| | `POST /v1/work-records/:id/recalculate-pending` | 老板 | 补录合同规则后对 `PENDING_RULE` 记录执行 CAS 补算（追加不可变新版本） |
| | `POST /v1/work-records/:id/corrections` | 老板/业务员 | 发起已提交记录更正审批（**漆工 403**；带 `expectedRowVersion`） |
| **审批中心** | `GET /v1/approvals` | 老板 | 查看待审/已审的超期补录与施工更正审批单 |
| | `POST /v1/approvals/:approvalId/decide` | 老板 | 通过/驳回审批（防无理由自审）；更正通过时原子追加新版本、移除部件标 `VOIDED`、CAS 推进 `row_version` |
| **质量返工** | `POST /v1/work-records/:id/reworks` | 老板/授权员工 | 针对原施工记录的部件登记我方质量返工（独立对象、`addedPanelCount: "0.000000"`，绝不增加板块数） |
| | `GET /v1/reworks` | 登录 | 漆工仅看本人返工；老板/业务员看授权门店返工 |
| | `POST /v1/reworks/:reworkId/verify` | 老板 | 核实返工（`VERIFY` / `CONVERT_TO_NEW` / `CANCEL`），重复核实 409 |
| **月度施工清单** | `GET /v1/stores/:storeId/manifests` | 老板/授权业务员 | 查询门店各月已发布清单摘要（**漆工 403**） |
| | `GET /v1/stores/:storeId/manifests/:workMonth/preview` | 老板/授权业务员 | 实时按 5 级互斥桶归类当月明细（`EXCLUDED > PENDING_RULE > DEFERRED > FORMAL` + 独立 `REWORK`），输出正式总量 `R` |
| | `GET /v1/stores/:storeId/manifests/:workMonth` | 老板/授权业务员 | 查看某月已发布清单当前快照、明细与全部历史不可变版本链 |
| | `POST /v1/stores/:storeId/manifests/:workMonth/publish` | 老板 | 追加不可变 `manifest_version` + `manifest_item` 快照并 CAS 切换 `current_version_id`；已关账月份报 `409 MANIFEST_CLOSED` |
| | `POST /v1/stores/:storeId/manifests/:workMonth/close` | 老板 | 追加 `CLOSED` 不可变快照锁定月份（原版本保留） |
| | `POST /v1/stores/:storeId/manifests/:workMonth/reopen` | 老板 | 必填原因；追加 `REVISED` 不可变快照后允许再次修订发布 |
| **4S 店结算数据** | `GET /v1/stores/:storeId/settlements` | 老板/授权业务员 | 查询结算版本链、**有效集合总量 `S`**（绝不简单相加历史版本）与未分解细化余额池（**漆工 403**） |
| | `POST /v1/stores/:storeId/settlements` | 老板/授权业务员 | 录入结算（支持 `INITIAL`/`REPLACE`/`INCREMENT`/`CORRECTION`/`REFINEMENT`；期间 `period` 与施工月 `workMonth` 分离；`INCREMENT` 强制 `sourceKey` 防重 `409`；`REFINEMENT` 扣减父级余额池守恒 `S`，超额 `422 REFINEMENT_EXCEEDS_PARENT`） |
| **对账与 G6 快照** | `GET /v1/stores/:storeId/reconciliations` | 老板/授权业务员 | 查询门店对账范围列表与最新 G6 快照指标（**漆工 403**） |
| | `POST /v1/stores/:storeId/reconciliations` | 老板 | 创建对账范围（1–6 级）与初始基线 `R0/S0`、初始化 `current_leaf_set` |
| | `GET /v1/stores/:storeId/reconciliations/:scopeId` | 老板/授权业务员 | 查看范围详情、基线、G5 候选计算（`E_current/P/N`）、差异叶子 FIFO 分配、余额池与 G6 历史快照链 |
| | `POST /v1/stores/:storeId/reconciliations/:scopeId/discrepancies` | 老板/授权业务员 | 登记差异叶子（确定性 `createdOrder` 供 FIFO 分配与 SET-03 LIFO 回退） |
| | `POST /v1/stores/:storeId/reconciliations/:scopeId/publish` | 老板 | 正式发布对账快照：G5 引擎 + 3 不变量校验 + FIFO/LIFO + `bpt.g6_publish_snapshot` + Node/PG 双摘要逐字节对拍 + CAS |
| | `GET /v1/stores/:storeId/reconciliations/:scopeId/verify-chain` | 老板/授权业务员 | 调用 PostgreSQL `bpt.g6_verify_snapshot_chain` 逐条复算 JCS/内容摘要/信封摘要/前链指针 |
| | `POST /v1/stores/:storeId/reconciliations/:scopeId/split` | 老板 | PRD §13.9 累计区间拆分为月度：校验 `U_R >= 0`（严禁负写）与 `S0` 守恒、父级退为 `RETIRED_CURRENT`、新叶集接管 |
| | `POST /v1/stores/:storeId/reconciliations/:scopeId/pools/migrate` | 老板 | PRD §13.9.4 / MIG-10 余额池（`U_R`/`U_S_base`）原子迁移至子月度基线（追加不可变池版本 + 迁移事件） |
| | `POST /v1/stores/:storeId/reconciliations/convert-to-interval` | 老板 | PRD §13.8 / G5 X10 月度转累计区间：按 `conversionEventId` 严格幂等、`E_inh_history` 只读继承不重计 `E_current` |
| **导出与运维** | `POST /v1/stores/:storeId/exports` | 角色隔离 | 审计化脱敏导出（CSV/JSON，防公式注入，SHA-256 留痕；漆工禁导清单/结算/对账；仅老板附 `reason` 可导明文 PII） |
| | `GET /v1/stores/:storeId/exports` | 授权访问 | 查询门店导出审计记录（漆工仅看本人） |
| | `GET /v1/ops/outbox` | 老板 | 查看 Outbox 队列 `PENDING/SENT/FAILED` 统计与最近记录 |
| | `POST /v1/ops/outbox/retry-failed` | 老板 | 将死信（`FAILED`）事件重新入队待异步消费 |
| | `GET /v1/platform/usage` | 平台开发者白名单 | 只读脱敏多租户活跃度与功能使用统计（不含任何车牌/VIN/手机号/单价明文；非白名单 403；写入 `PLATFORM_USAGE_VIEW` 审计） |

---

## 5. 微信小程序原生端页面地图（共 18 个页面）

`miniprogram/app.json` 注册清单与角色可见性：

| 路由路径 | 定位 | 角色可见性 | 核心交互与对接接口 |
|---|---|---|---|
| `pages/home/home` | Tab 1：首页 | 全部（差异化展示） | 本月有效板块数、待定数、待审数；**仅老板/业务员显示“已发布清单 R”与“4S 有效结算 S”卡片** |
| `pages/business/business` | Tab 2：业务 | 全部（按角色分块） | 施工管理（全部） / **清单与结算（老板+业务员）** / 经销商管理（仅老板） |
| `pages/messages/messages` | Tab 3：消息 | 全部 | 四类消息筛选（后端自动对漆工屏蔽 `SETTLEMENT` 类消息） |
| `pages/profile/profile` | Tab 4：我的 | 全部 | 账号角色、多门店切换、退出登录 |
| `pages/login/login` | 登录页 | 未登录 | 微信一键登录 / 开发 Mock 码（`mock-painter`/`mock-owner`/`mock-salesperson`）+ 8 位员工邀请码输入框 |
| `pages/work-register/work-register` | 作业登记 | 全部授权员工 | 车牌/VIN/工单号/车辆身份照兜底、多选部件微板块 2 位预览、特殊小件拍照上传、超 3 天自动提示填补录原因、幂等防重提交 |
| `pages/work-history/work-history` | 施工记录 | 全部 | 按月与状态（含 `PENDING_RULE`）筛选分页列表 |
| `pages/work-detail/work-detail` | 施工详情 | 越权 404 | 部件明细、签名照片预览、历史版本链、老板待定补算按钮、业务员/老板更正申请、质量返工入口 |
| `pages/reworks/reworks` | 质量返工 | 全部 | 返工列表与老板核实（核实通过 / 转新业务 / 取消） |
| `pages/stores/stores` | 门店管理 | 仅老板 | 门店列表、新建与编辑门店档案 |
| `pages/staff/staff` | 员工与权限 | 仅老板 | 生成/撤销 8 位邀请码、调整多门店授权、停用/启用成员 |
| `pages/contract-rules/contract-rules` | 合同规则 | 老板可管 / 员工只读 | 查看门店规则版本链并展开逐项明细、自动继承当前版本（或任意历史版本）发布新版、自定义合同项目/条款号/参考单价、内置租户自定义部件库增改与软停用 |
| `pages/approvals/approvals` | 审批中心 | 仅老板 | 统一处理“超期补录”与“已提交记录更正”两类审批单 |
| `pages/manifest/manifest` | **月度施工清单** | **老板 / 业务员** | 门店+月份选择、5 级互斥桶切换预览、历史版本链、老板 CAS 发布/修订/关账/授权重开 |
| `pages/settlement/settlement` | **4S 店结算数据** | **老板 / 业务员** | 门店+结算期选择、有效总量 `S` 与未分解余额池看板、5 种关系录入表单（`CORRECTION` 自动切 `text` 键盘支持负数）、版本链展示 |
| `pages/reconciliation/reconciliation` | **对账看板与 G6 快照** | **老板 / 业务员** | 范围切换与新建、G5 候选 `E/P/N` 指标卡、差异叶子登记与 FIFO 分配、老板 G6 快照正式发布、PG 链式全量回放校验与摘要展示 |
| `pages/exports/exports` | **数据导出与审计** | 全部（角色隔离） | 按权限导出脱敏 CSV/JSON（漆工仅本人施工记录；老板附原因可导明文 PII）、一键复制结果、SHA-256 审计历史列表 |
| `pages/platform-ops/platform-ops` | **开发者运营看板** | **仅平台开发者白名单** | 全平台总览 KPI、Outbox 健康状态、按老板（租户）展示活跃状态/门店人数/单量/待定规则单/7 项功能使用徽章（纯脱敏只读，普通老板不可见） |

**公共前端工具**：
- [`miniprogram/utils/request.js`](../miniprogram/utils/request.js)：统一附加 Bearer Token，遇 `401` 自动单飞静默刷新 `POST /v1/auth/refresh` 并重放原请求，刷新失败清会话跳转登录。
- [`miniprogram/utils/session.js`](../miniprogram/utils/session.js)：管理 `bpt_access_token`、`bpt_refresh_token`、`bpt_profile`、`bpt_current_store_id` 本地缓存与登录守卫。
- [`miniprogram/utils/plate-qty.js`](../miniprogram/utils/plate-qty.js)：`toMicros`、`toWire`、`toDisplay2`、`sumMicros`、`formatSignedDisplay2`（无浮点运算）。

---

## 6. 门禁状态与下一阶段（Stage 3 / Stage 4）接手路线图

### 6.1 当前门禁与里程碑总表

| 阶段 / 门禁 | 状态 | 说明与证据 |
|---|---|---|
| **G0–G5** | 已关闭（原始归档） | 冻结 PRD V3.2、架构文档、`formal_engine.py`（194,481/194,481 核验证向量）见根目录 `钣喷通_G6关闭_G7启动_终极交付.zip` |
| **G6-LEGACY-REM-001** | **已补测通过** | 已在真实 PostgreSQL 16.16 实跑发现并修复 `search_path` 缺陷，产出 `200_g6_snapshot_hash_up_v1.1.sql` 与实跑验收报告 |
| **G7-Stage 1（PRD §4–§9）** | **已完成并实测通过** | 迁移 `001`–`009`、27 个接口、13 个小程序页面、46/46 PG16 测试 PASS |
| **G7-Stage 2（PRD §10–§12）** | **已完成并实测通过** | 迁移 `010`、新增 8 个接口（总计 38 个）、新增 2 个小程序页面（总计 15 个）、49/49 PG16 测试 PASS |
| **G7-Stage 3（PRD §13–§15 + G5/G6/G7 门禁）** | **已完成并实测通过** | 迁移 `011`、`formalEngine.js`（Node↔Python 逐字节对拍）、9 个对账/G6 接口（总计 47 个）、16 页面、SET-03 LIFO + MIG-10/11 故障注入回滚 + X10 幂等，53/53 PG16 测试 PASS |
| **G7-Stage 4（生产就绪 + G8 发布门禁）** | **工程项全部实测 PASS；待生产部署与负责人签核** | 迁移 `012`、S3/COS/OSS SigV4 对象存储、微信手机号 PII 加密绑定、审计化脱敏导出、Outbox `SKIP LOCKED` 消费者、`gate:g8` 预检 6/6 PASS、**57/57 PG16 测试 PASS**；签核单见 [`docs/governance/G8_发布门禁与签核清单_V1.0.md`](governance/G8_发布门禁与签核清单_V1.0.md) |

### 6.2 上线窗口操作与负责人签核单（G8 Go-Live）

工程代码已全部具备生产部署条件，上线窗口按 [`docs/governance/G8_发布门禁与签核清单_V1.0.md`](governance/G8_发布门禁与签核清单_V1.0.md) 执行以下操作后运行 `NODE_ENV=production npm.cmd run gate:g8 -- --strict`：

- [ ] **对象存储上线配置**：配置私有桶 `STORAGE_DRIVER=s3`、`S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`（代码与 SigV4 预签名已实测完成）。
- [ ] **真实微信登录与发版配置**：配置 `WX_APPID`、`WX_SECRET`、`MOCK_WX_LOGIN=false`，将 `miniprogram/app.js` 改为 `devMock: false` 与已备案 HTTPS `apiBaseUrl`，并配置微信后台合法域名。
- [ ] **密钥与环境强校验**：`NODE_ENV=production`、高熵随机 `JWT_SECRET`（≥32 字节）与 `PII_KEY`（≥32 字节且独立离线备份）。
- [ ] **数据库与 Worker 守护部署**：业务账号仅授予 `bpt_app`，跑 `db:migrate` 与 `db:partitions`（严禁对生产执行 `db:seed`），独立进程启动 `npm.cmd run worker:outbox`。
- [ ] **治理签核**：项目负责人签核 `docs/api/openapi.yaml` 正式版并签署 `G8_发布门禁与签核清单_V1.0.md` 关闭 `G7-API-001` / `G7-API-002` / `G7-AUTH-001` 与 `G8-RELEASE`。

---

## 7. 本地开发、自动化测试与日常运维命令（Windows PowerShell）

### 7.1 本地启动（保持两个终端运行）

```powershell
# 首次安装依赖
cd "C:\Users\Administrator\Desktop\钣喷通小程序\backend"
npm.cmd install

# 终端 1：启动本地持久化 PostgreSQL 16（端口 54329，自动跑 001–010 迁移 + 种子数据）
npm.cmd run db:dev
# 就绪标志：[db] PostgreSQL 就绪：postgres://postgres:postgres@127.0.0.1:54329/bpt
# 关闭请按 Ctrl+C 优雅停库

# 终端 2：启动 Node.js 后端 API（http://localhost:3000）
npm.cmd start
# 就绪标志：[bpt-backend] PostgreSQL 连接正常
```

- **健康探活**：`curl.exe http://127.0.0.1:3000/healthz` → `{"ok":true,"db":true}`
- **微信开发者工具**：导入 `miniprogram/`，勾选 **不校验合法域名**；开发 Mock 码：
  - `mock-owner`（老板，全权限，默认含两家种子门店）
  - `mock-salesperson`（业务员，默认授权门店，可预览清单与录入 4S 结算）
  - `mock-painter`（漆工，仅本人施工与返工，清单/结算强制 403）
  - 也可由老板在“员工与权限”生成 8 位邀请码，用任意新 `mock-xxx` + 邀请码实测入驻。

### 7.2 全量回归校验命令（每次改动必跑）

```powershell
# 1. 前端 6 位定点十进制（无符号 + 有符号）纯函数测试
node tests\plate-qty.test.js

# 2. OpenAPI YAML 合法性校验
python -c "import yaml; doc=yaml.safe_load(open('docs/api/openapi.yaml',encoding='utf-8')); print('paths:',len(doc['paths']))"

# 3. 后端全量 63 项真实 PostgreSQL 16 测试（独立启停临时 PG16，不污染开发库）
cd backend
npm.cmd test

# 4. G8 发布门禁自动化预检与 Outbox 单次消费演练
npm.cmd run gate:g8
npm.cmd run worker:outbox -- --once
```

### 7.3 环境变量配置表（参考 `backend/.env.example`）

| 变量名 | 生产必填 | 开发默认值 | 说明 |
|---|---|---|---|
| `NODE_ENV` | **是** | `development` | 生产设为 `production`，缺关键密钥拒绝启动 |
| `PORT` | 否 | `3000` | HTTP 监听端口 |
| `DATABASE_URL` | **是** | `postgres://postgres:postgres@127.0.0.1:54329/bpt` | 生产必须用 `bpt_app` 角色账号 |
| `JWT_SECRET` | **是** | 开发内置不安全值 | ≥ 32 字节高熵随机串 |
| `PII_KEY` | **是** | 开发内置不安全值 | ≥ 32 字节高熵随机串，**上线后严禁修改或丢失** |
| `MOCK_WX_LOGIN` | **是** | 开发 `true` / 生产 `false` | 生产必须 `false` |
| `WX_APPID` / `WX_SECRET` | **是** | 空 | 微信小程序 AppID / AppSecret |
| `ACCESS_TOKEN_TTL_SECONDS` | 否 | `7200` | Access Token 有效期（秒） |
| `REFRESH_TOKEN_TTL_SECONDS` | 否 | `2592000` | Refresh Token 有效期（秒，30 天） |
| `UPLOAD_DIR` | 否 | `backend/.uploads` | 本地开发照片目录（Stage 4 替换为 COS/OSS） |

---

## 8. 实战踩坑与故障排查手册（Troubleshooting）

以下均为本项目中**真实遇到并已定位修复**的问题，后续接手请直接避坑：

| 现象 / 报错 | 根因 | 解决方案与规避规则 |
|---|---|---|
| PowerShell 敲 `npm` 报 `PSSecurityException` | Windows 禁止执行 `.ps1` 脚本 | 所有 npm 命令一律改用 `npm.cmd` |
| PG16 `initdb` 报 `invalid byte sequence for encoding "UTF8"` | 工作区路径含中文（`钣喷通小程序`） | 已在 `backend/src/db/embedded.js` 中把 PG16 二进制与数据目录固定到纯 ASCII 的 `%LOCALAPPDATA%\bpt-pg16` 与 `%LOCALAPPDATA%\bpt-pgdata` |
| PG16 建生成列报 `generation expression is not immutable` | 对 `DATE` 调用 `date_trunc('month', d)` 依赖会话时区 | 一律改用纯日期算术 `d - (EXTRACT(DAY FROM d)::int - 1)`（见 `003` 与 `manifestService.js`） |
| 参数化 SQL `is_effective = ($2 > 0)` 类型推断报错 | `$2` 以字符串传参，`text > integer` 无法匹配操作符 | 显式传递布尔参数 `$3` 或强转 `$2::numeric > 0`（见 `settlementService.js`） |
| 归档 G6 SQL 报 `42883: function digest(bytea, unknown) does not exist` | 函数 `SET search_path` 漏掉 `pgcrypto` 所在 Schema（本库 `001` 将 `pgcrypto` 安装在 `bpt`，独立环境可能在 `public`） | 统一使用 `SET search_path = pg_catalog, bpt, public`（见 `011_stage3_reconciliation_g6.sql`） |
| 小程序登录后报 `request fail` | 本地后端未启动或未勾合法域名 | 确认终端 1 `db:dev` 与终端 2 `start` 运行中；`curl.exe http://127.0.0.1:3000/healthz`；开发者工具勾选“不校验合法域名” |
| 手机端结算更正无法输入负号 `-` | 微信 `input type="digit"` 键盘无负号键 | `pages/settlement` 在 `relationType === 'CORRECTION'` 时自动切换 `type="text"` |
| 旧版 Mock 缓存导致登录跳转异常 | 旧缓存存了非 UUID `u-xxxx` / `s-1` | 后端 `loadUserContext` 已对非 UUID Token 安全返回 `401`；必要时在微信开发者工具点“清缓存 → 清除数据缓存” |
| 本地 `dev-db` 数据脏了需重置 | 开发过程测试数据混杂 | 先 `Ctrl+C` 停掉 `db:dev`，删除 `%LOCALAPPDATA%\bpt-pgdata`，再执行 `npm.cmd run db:dev` |
| `db:partitions` 报 `23514` | 目标月份已有数据落入 `*_default` 分区 | 维护窗口将对应月份数据暂迁出默认分区，建分区后再导回；日常务必提前预建 |
