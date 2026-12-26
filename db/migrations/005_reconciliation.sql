-- 005 对账：范围 / 基线 / 余额池 / 计算 / 差异 / 分配 / 迁移
-- ⚠ 状态：结构草案。本文件依据《技术架构与数据库设计 V1.0》§2.2 对象清单与 ADR-007 编写，
--   未逐条对照《对账计算引擎规范》的公式细节；calculation_result 采用“指标行”形式（metric_code + qty）
--   以避免在公式定版前写死列。公式相关约束待 A5（引擎集成）门禁时复核。
-- 非负池：U_R / U_S_base 必须 >= 0；有符号：A_S_base / E_restated（ADR-007 §2.1）。

BEGIN;
SET search_path = bpt, public;

-- ---------- 范围 ----------
CREATE TABLE reconciliation_scope (
  scope_id            UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL,
  store_id            UUID NOT NULL,
  scope_level         SMALLINT NOT NULL CHECK (scope_level BETWEEN 1 AND 6),
  current_version_id  UUID,
  row_version         BIGINT NOT NULL DEFAULT 1,
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, scope_id)
);

CREATE TABLE scope_version (
  scope_version_id UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  scope_id         UUID NOT NULL,
  version_no       INTEGER NOT NULL CHECK (version_no >= 1),
  parent_scope_version_id UUID REFERENCES scope_version(scope_version_id),   -- 父子谱系
  status           TEXT NOT NULL CHECK (status IN ('CANDIDATE','CURRENT','RETIRED_CURRENT','HISTORICAL','FAILED')),
  period_start     DATE NOT NULL,
  period_end       DATE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (tenant_id, scope_id, version_no),
  UNIQUE (tenant_id, scope_version_id)
);
ALTER TABLE reconciliation_scope ADD CONSTRAINT scope_current_fk
  FOREIGN KEY (current_version_id) REFERENCES scope_version(scope_version_id) DEFERRABLE INITIALLY DEFERRED;

-- 当前有效集合：同一根范围仅一个 current（父子当前互斥，发布时整体替换）
CREATE TABLE current_leaf_set (
  set_id         UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  root_scope_id  UUID NOT NULL,
  version_no     INTEGER NOT NULL CHECK (version_no >= 1),
  is_current     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, root_scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id),
  UNIQUE (tenant_id, root_scope_id, version_no)
);
CREATE UNIQUE INDEX current_leaf_set_one_current ON current_leaf_set (tenant_id, root_scope_id) WHERE is_current;

CREATE TABLE current_leaf_member (
  set_id       UUID NOT NULL REFERENCES current_leaf_set(set_id),
  member_type  TEXT NOT NULL CHECK (member_type IN ('SCOPE','BALANCE_POOL')),
  member_id    UUID NOT NULL,
  source_qty   plate_qty_signed NOT NULL,
  PRIMARY KEY (set_id, member_type, member_id)
);

-- ---------- 基线 / 余额池 ----------
CREATE TABLE baseline_version (
  baseline_version_id UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  scope_version_id UUID NOT NULL,
  version_no       INTEGER NOT NULL CHECK (version_no >= 1),
  r0               plate_qty NOT NULL,
  s0               plate_qty NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, scope_version_id) REFERENCES scope_version(tenant_id, scope_version_id),
  UNIQUE (tenant_id, scope_version_id, version_no),
  UNIQUE (tenant_id, baseline_version_id)
);

CREATE TABLE approval (
  approval_id   UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenant(tenant_id),
  object_type   TEXT NOT NULL,
  object_id     UUID NOT NULL,
  applicant_id  UUID NOT NULL REFERENCES app_user(user_id),
  approver_id   UUID REFERENCES app_user(user_id),
  result        TEXT NOT NULL DEFAULT 'PENDING' CHECK (result IN ('PENDING','APPROVED','REJECTED')),
  self_approval_reason_code TEXT,                   -- 老板例外需留痕
  decided_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (approver_id IS NULL OR approver_id <> applicant_id OR self_approval_reason_code IS NOT NULL),
  UNIQUE (tenant_id, approval_id)
);

CREATE TABLE baseline_adjustment (
  adjustment_id    UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  baseline_version_id UUID NOT NULL,
  adjustment_type  TEXT NOT NULL CHECK (adjustment_type = 'A_S_base'),
  qty              plate_qty_signed NOT NULL,      -- 有符号，不是真实事件
  approval_id      UUID NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, baseline_version_id) REFERENCES baseline_version(tenant_id, baseline_version_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approval(tenant_id, approval_id)
);

CREATE TABLE balance_pool_version (
  pool_version_id  UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  pool_type        TEXT NOT NULL CHECK (pool_type IN ('U_R','U_S_base')),
  owner_scope_id   UUID NOT NULL,
  version_no       INTEGER NOT NULL CHECK (version_no >= 1),
  original_qty     plate_qty NOT NULL,
  remain_qty       plate_qty NOT NULL,             -- 非负：禁止负写 U_R / U_S_base 抵消超分配
  moved_qty        plate_qty NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, owner_scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id),
  UNIQUE (tenant_id, owner_scope_id, pool_type, version_no),
  CHECK (remain_qty + moved_qty = original_qty)    -- 守恒，精确十进制，无容差
);

CREATE TABLE balance_migration_event (
  event_id       UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  from_pool_version_id UUID NOT NULL REFERENCES balance_pool_version(pool_version_id),
  to_pool_version_id   UUID NOT NULL REFERENCES balance_pool_version(pool_version_id),
  qty            plate_qty NOT NULL,
  before_hash    BYTEA,
  after_hash     BYTEA,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE conversion_event (
  conversion_event_id UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  before_snapshot_id UUID,
  after_snapshot_id  UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)               -- 同 conversion_event_id 幂等
);

-- ---------- 计算 ----------
CREATE TABLE calculation_rule_version (
  rule_id          UUID PRIMARY KEY,
  semantic_version TEXT NOT NULL,
  formula_hash     BYTEA NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (semantic_version)
);

CREATE TABLE calculation_run (
  run_id           UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  scope_version_id UUID NOT NULL,
  rule_id          UUID NOT NULL REFERENCES calculation_rule_version(rule_id),
  input_refs       JSONB NOT NULL,                  -- 钉扎的清单/结算/基线/规则/分配版本集合
  status           TEXT NOT NULL CHECK (status IN ('CANDIDATE','PUBLISHED','FAILED')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, scope_version_id) REFERENCES scope_version(tenant_id, scope_version_id),
  UNIQUE (tenant_id, run_id)
);

-- 指标行：R0/S0/R/S/A/W/T/C/G0/K/E/P/N 等；禁止人工修改（见 007）
CREATE TABLE calculation_result (
  run_id       UUID NOT NULL,
  tenant_id    UUID NOT NULL,
  metric_code  TEXT NOT NULL,
  qty          plate_qty_signed NOT NULL,
  PRIMARY KEY (run_id, metric_code),
  FOREIGN KEY (tenant_id, run_id) REFERENCES calculation_run(tenant_id, run_id),
  CHECK (metric_code NOT IN ('U_R','U_S_base') OR qty >= 0)
);

-- ---------- 差异 / 叶子 / 分配 ----------
CREATE TABLE discrepancy_item (
  item_id        UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  scope_id       UUID NOT NULL,
  historical_qty plate_qty_signed NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id),
  UNIQUE (tenant_id, item_id)
);

CREATE TABLE discrepancy_leaf (
  leaf_id         UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL,
  item_id         UUID NOT NULL,
  leaf_type       TEXT NOT NULL,
  source_event_id UUID,
  is_current      BOOLEAN NOT NULL DEFAULT TRUE,    -- 当前/历史分离
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, item_id) REFERENCES discrepancy_item(tenant_id, item_id),
  UNIQUE (tenant_id, leaf_id)
);

CREATE TABLE allocation_version (
  allocation_version_id UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL,
  scope_id          UUID NOT NULL,
  algorithm_version TEXT NOT NULL,                  -- FIFO/LIFO 可复算
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id),
  UNIQUE (tenant_id, allocation_version_id)
);

CREATE TABLE allocation_line (
  allocation_version_id UUID NOT NULL,
  tenant_id     UUID NOT NULL,
  leaf_id       UUID NOT NULL,
  qty           plate_qty NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('ALLOCATED','LOCKED','ABANDONED','UNDECOMPOSED')),
  order_key     TEXT NOT NULL,                      -- 确定性排序键 created_at, discrepancy_id, leaf_id
  PRIMARY KEY (allocation_version_id, leaf_id),
  FOREIGN KEY (tenant_id, allocation_version_id) REFERENCES allocation_version(tenant_id, allocation_version_id),
  FOREIGN KEY (tenant_id, leaf_id) REFERENCES discrepancy_leaf(tenant_id, leaf_id)
);

-- 来源唯一所有者：同一 source_event 在同一归属类别下只能有一个当前所有者
CREATE TABLE current_ownership (
  tenant_id       UUID NOT NULL,
  source_event_id UUID NOT NULL,
  ownership_class TEXT NOT NULL,
  owner_scope_id  UUID NOT NULL,
  PRIMARY KEY (tenant_id, source_event_id, ownership_class),
  FOREIGN KEY (tenant_id, owner_scope_id) REFERENCES reconciliation_scope(tenant_id, scope_id)
);

CREATE TABLE claim_migration_event (
  migration_event_id UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL,
  old_ref       JSONB NOT NULL,
  new_ref       JSONB NOT NULL,
  qty           plate_qty NOT NULL,
  release_qty   plate_qty NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
