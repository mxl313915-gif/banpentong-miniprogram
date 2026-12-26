-- 010 第二阶段：月度施工清单互斥桶/版本/关账重开 + 4S店结算数据有效集合与4种修正关系
-- 依据：冻结 PRD V3.2 第10章、第11章、第12章

BEGIN;
SET search_path = bpt, public;

-- ---------- 1. 月度施工清单扩展（PRD §10.4 / §11） ----------
ALTER TABLE manifest_version
  ADD COLUMN IF NOT EXISTS change_reason       TEXT,
  ADD COLUMN IF NOT EXISTS formal_item_count   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_rule_count  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deferred_count      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS excluded_count      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rework_count        INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_by           UUID REFERENCES app_user(user_id);

-- 扩展互斥统计桶：增加 DEFERRED（暂缓处理桶：待审补录 / 缺特殊件照 / 存在待处理更正，PRD §10.4）
ALTER TABLE manifest_item
  DROP CONSTRAINT IF EXISTS manifest_item_bucket_check,
  ADD CONSTRAINT manifest_item_bucket_check
    CHECK (bucket IN ('FORMAL','PENDING_RULE','DEFERRED','EXCLUDED','REWORK','CORRECTION')),
  ADD COLUMN IF NOT EXISTS bucket_reason TEXT;

-- 已发布的 manifest_version 不可被 UPDATE/DELETE（关账/修订/重开一律追加新版本 + CAS 切换 manifest.current_version_id）
DROP TRIGGER IF EXISTS manifest_version_immutable ON manifest_version;
CREATE TRIGGER manifest_version_immutable
  BEFORE UPDATE OR DELETE ON manifest_version FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

REVOKE UPDATE, DELETE ON manifest_version FROM bpt_app;

-- ---------- 2. 4S 店结算数据扩展（PRD §12：期间与施工月份分离、4种修正关系、有效集合与细化余额） ----------
ALTER TABLE settlement_batch
  ADD COLUMN IF NOT EXISTS period_start    DATE,
  ADD COLUMN IF NOT EXISTS period_end      DATE,
  ADD COLUMN IF NOT EXISTS settlement_date DATE,
  ADD COLUMN IF NOT EXISTS work_month      DATE,   -- 可空：无法明确归属单一施工月份时为 NULL（PRD §12.3）
  ADD COLUMN IF NOT EXISTS note            TEXT;

ALTER TABLE settlement_version
  ADD COLUMN IF NOT EXISTS store_id            UUID,
  ADD COLUMN IF NOT EXISTS version_no          INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS total_qty           plate_qty_signed NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS remaining_pool_qty  plate_qty NOT NULL DEFAULT 0,   -- 明细细化时父级剩余未分解余额（PRD §12.8）
  ADD COLUMN IF NOT EXISTS source_key          TEXT,                           -- 增量补充防重来源标识（PRD §12.6）
  ADD COLUMN IF NOT EXISTS reason              TEXT,
  ADD COLUMN IF NOT EXISTS created_by          UUID REFERENCES app_user(user_id);

CREATE UNIQUE INDEX IF NOT EXISTS settlement_version_source_key_uq
  ON settlement_version (tenant_id, store_id, source_key) WHERE source_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS settlement_version_effective_idx
  ON settlement_version (tenant_id, store_id, is_effective) WHERE is_effective;

COMMIT;
