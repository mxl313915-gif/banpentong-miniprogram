# 钣喷通 G6-LEGACY-REM-001 PostgreSQL 16 跨语言黄金向量实跑验收报告 V1.0

- **对应遗留项**：`G6-LEGACY-REM-001`（原状态：`NOT_RUN`，原因：历史云端沙箱无 PostgreSQL）
- **实跑时间**：2026-12-12T07:05:24Z（UTC+08:00 15:05:24）
- **数据库版本**：`PostgreSQL 16.16, compiled by Visual C++ build 1944, 64-bit`
- **原始证据 JSON**：[G6-LEGACY-REM-001_runtime_evidence.json](G6-LEGACY-REM-001_runtime_evidence.json)
- **历史归档完整性**：所有历史归档 ZIP 原样未修改；冻结 PRD V3.2 未修改；未伪造任何签字或电子章。

---

## 1. 实跑发现的真实缺陷（原始 V1.0 SQL）

按官方安装顺序（`G3 001_schema_up.sql` → `002_roles.sql` → `G4 100_g4_ledger_up.sql` → `110_g4_event_registry_seed.sql` → `G6 200_g6_snapshot_hash_up.sql`）在真实 PostgreSQL 16.16 执行原版 V1.0 时，**暴露了一个静态核查未能发现的真实运行缺陷**：

- **报错**：`SQLSTATE 42883: function digest(bytea, unknown) does not exist`
- **根因**：`200_g6_snapshot_hash_up.sql`（SHA-256 `59ecb1ca5380282b2a45b77cb1756c4bf364f565f371cd4a888c7b5cc0c0fd2a`）中 `bpt.g6_sha256_hex(text)` 指定了 `SET search_path = pg_catalog`，屏蔽了 `pgcrypto` 扩展所在 `public` schema，导致 `digest(convert_to(p_text, 'UTF8'), 'sha256')` 无法解析。
- **最小修复**：仅将该函数改为 `SET search_path = pg_catalog, public`，另存为 [db/g6_reference/200_g6_snapshot_hash_up_v1.1.sql](../../db/g6_reference/200_g6_snapshot_hash_up_v1.1.sql)（SHA-256 `c962b77c88c89a70157841468123583d4473972e59f26e186ca7a7a4be72a6c7`）。

---

## 2. 跨语言黄金向量与回滚实跑结果（全部通过）

### 2.1 Python 参考实现复跑
- `run_python_reference_tests.py`：**24 / 24 PASS**（`failed = 0`）。

### 2.2 PostgreSQL 16.16 实跑结果（11 / 11 PASS）
| # | 检查项 | 结果 |
|---|---|---|
| 1–4 | G3 `001_schema_up` / `002_roles`、G4 `100_g4_ledger_up` / `110_g4_event_registry_seed` | PASS |
| 5 | G6 `200_g6_snapshot_hash_up_v1.1.sql` 安装 | PASS |
| 6 | 官方 `210_g6_golden_vectors_test.sql` 执行 | PASS |
| 7 | 4 条黄金向量逐字节核对（`content_jcs_hex` / `content_hash` / `envelope_jcs_hex` / `envelope_hash` / `g6_envelope_preimage()`） | **4 / 4 PASS** |
| 8 | JCS 严格性：拒绝 JSON number（`22023`）与 UTF-16 代理对键序（`U+1F600 < U+E000`） | PASS |
| 9–11 | `299_g6_snapshot_hash_down.sql` 回滚、表清理核验、V1.1 重新安装 | PASS |

### 2.3 四条黄金向量实跑摘要
| 向量 ID | `content_hash`（Python ↔ PG16 一致） | `envelope_hash`（Python ↔ PG16 一致） |
|---|---|---|
| `GV-001-FIRST-NULL-UNICODE` | `6f493bc8b9569d3b352d94a4fbb3bc041e27e6a7752577c7082a153e35dfcddb` | `d321324803a75fbfd6c748eb2f40779dd0e9d2f4de6a98d9ff05cc30c84111ac` |
| `GV-002-SAME-CONTENT-NEW-ENVELOPE` | `6f493bc8b9569d3b352d94a4fbb3bc041e27e6a7752577c7082a153e35dfcddb` | `23623f85623b07f00ecece4e78ab39865a3f94f50cde392cb7d89694da147508` |
| `GV-003-BUSINESS-CHANGE` | `b1d93644cc19586766f604de6cf443dce9f90a99908be10ca9a391b40ff2b573` | `5f438573815c335950f2d40aa86e25b40bb3eb40e74461b23b78bd3b794c0ce2` |
| `GV-004-ARRAY-ORDER-SENSITIVE` | `2f2566a6fe0eaba7f76ff567143cec52e61524ccb7807244c9461c88d5fcb174` | `36962d4a85ced18f6b73fe87e8e8b72c3c9e124c52840431f97ed0028454db50` |

---

## 3. 结论与状态建议
- 经 V1.1 `search_path` 单行修复后，Python 参考实现与 PostgreSQL 16.16 在 RFC 8785 JCS 字节输出与双 SHA-256 摘要上达到**100% 逐字节一致**，回滚与重装均通过。
- `G6-LEGACY-REM-001` 已具备真实 PostgreSQL 16 运行验收证据，待项目负责人确认后可将状态由 `OPEN_LEGACY` 更新为 `CLOSED_VERIFIED_V1_1`（注：未来接入 G7/G8 生产库时须直接采用 `200_g6_snapshot_hash_up_v1.1.sql`，勿再用原版 V1.0）。
