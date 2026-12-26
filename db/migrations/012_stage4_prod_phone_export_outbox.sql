-- 012 第四阶段：生产就绪扩展（用户手机号 PII 加密绑定、审计化脱敏导出作业、Outbox 异步消费重试/死信）
-- 说明：顺延只增不改，不修改既有迁移 001–011。

BEGIN;
SET search_path = bpt, public;

-- ---------- 1. 用户手机号 PII 分离存储（严禁明文落库；展示仅用 phone_masked） ----------
ALTER TABLE app_user
  ADD COLUMN IF NOT EXISTS phone_hash   BYTEA,
  ADD COLUMN IF NOT EXISTS phone_cipher BYTEA,
  ADD COLUMN IF NOT EXISTS phone_masked TEXT;

CREATE INDEX IF NOT EXISTS app_user_phone_hash_idx
  ON app_user (phone_hash) WHERE phone_hash IS NOT NULL;

-- ---------- 2. 审计化脱敏数据导出记录表（不可删改） ----------
CREATE TABLE IF NOT EXISTS export_job (
  export_id       UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenant(tenant_id),
  store_id        UUID NOT NULL,
  export_type     TEXT NOT NULL CHECK (export_type IN ('WORK_RECORDS','MANIFEST','SETTLEMENT','RECONCILIATION')),
  format          TEXT NOT NULL CHECK (format IN ('CSV','JSON')),
  mask_pii        BOOLEAN NOT NULL DEFAULT TRUE,
  params          JSONB NOT NULL DEFAULT '{}'::jsonb,
  row_count       INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  content_sha256  BYTEA NOT NULL,
  filename        TEXT NOT NULL,
  reason          TEXT,
  created_by      UUID NOT NULL REFERENCES app_user(user_id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id)
);

CREATE INDEX IF NOT EXISTS export_job_store_idx
  ON export_job (tenant_id, store_id, created_at DESC);

DROP TRIGGER IF EXISTS export_job_immutable ON export_job;
CREATE TRIGGER export_job_immutable
  BEFORE UPDATE OR DELETE ON export_job FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

GRANT SELECT, INSERT ON export_job TO bpt_app;
REVOKE UPDATE, DELETE ON export_job FROM bpt_app;

-- ---------- 3. Outbox 异步消费重试/退避/死信支持（ADR-005） ----------
ALTER TABLE outbox_event
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error    TEXT,
  ADD COLUMN IF NOT EXISTS locked_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS worker_id     TEXT;

CREATE INDEX IF NOT EXISTS outbox_pending_retry_idx
  ON outbox_event (next_retry_at NULLS FIRST, created_at)
  WHERE status = 'PENDING';

COMMIT;
