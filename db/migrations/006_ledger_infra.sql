-- 006 账本 / 快照 / 校验 / Outbox / 审计
-- 事件账本与审计追加写；快照不可变；Outbox 仅承载异步副作用（ADR-005）。

BEGIN;
SET search_path = bpt, public;

-- ---------- 业务事件账本（按月分区；分区键必须在主键内） ----------
CREATE TABLE business_event (
  event_id        UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  aggregate_type  TEXT NOT NULL,
  aggregate_id    UUID NOT NULL,
  aggregate_version BIGINT NOT NULL,
  event_type      TEXT NOT NULL,
  causation_id    UUID,
  correlation_id  UUID,
  payload         JSONB NOT NULL,
  payload_hash    BYTEA NOT NULL,
  prev_hash       BYTEA,                           -- 事件链
  PRIMARY KEY (event_id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE business_event_default PARTITION OF business_event DEFAULT;
CREATE INDEX business_event_agg ON business_event (tenant_id, aggregate_type, aggregate_id, aggregate_version);
-- 运维：按月创建分区，例如
--   CREATE TABLE business_event_2026_12 PARTITION OF business_event FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

-- ---------- 快照 ----------
CREATE TABLE reconciliation_snapshot (
  snapshot_id    UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  store_id       UUID,
  run_id         UUID,
  content_hash   BYTEA NOT NULL,                  -- 内容哈希：回放一致性
  envelope_hash  BYTEA NOT NULL,                  -- 信封哈希：审计链完整性（ADR-006）
  previous_hash  BYTEA,
  published_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_by   UUID REFERENCES app_user(user_id),
  UNIQUE (tenant_id, snapshot_id)
);

CREATE TABLE snapshot_component (
  snapshot_id     UUID NOT NULL REFERENCES reconciliation_snapshot(snapshot_id),
  component_type  TEXT NOT NULL,                  -- 附件只记 attachment_id + 摘要，不记临时 URL
  component_hash  BYTEA NOT NULL,
  PRIMARY KEY (snapshot_id, component_type)
);

-- ---------- 发布校验（40 项门禁） ----------
CREATE TABLE validation_run (
  validation_run_id UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL,
  target_type   TEXT NOT NULL,
  target_id     UUID NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('PASS','FAIL')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE validation_result (
  validation_run_id UUID NOT NULL REFERENCES validation_run(validation_run_id),
  check_code    TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('PASS','FAIL','SKIPPED')),
  evidence      JSONB,
  PRIMARY KEY (validation_run_id, check_code)
);

-- ---------- Outbox ----------
CREATE TABLE outbox_event (
  outbox_id     UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL,
  topic         TEXT NOT NULL,
  payload       JSONB NOT NULL,                   -- 必须携带源 snapshot_id/version
  status        TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ
);
CREATE INDEX outbox_pending ON outbox_event (created_at) WHERE status = 'PENDING';

-- ---------- 审计（与业务事件分离；按月分区） ----------
CREATE TABLE audit_log (
  log_id        UUID NOT NULL,
  tenant_id     UUID,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id UUID,
  action        TEXT NOT NULL,
  object_type   TEXT,
  object_id     UUID,
  before_hash   BYTEA,
  after_hash    BYTEA,
  reason        TEXT,
  PRIMARY KEY (log_id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE audit_log_default PARTITION OF audit_log DEFAULT;

COMMIT;
