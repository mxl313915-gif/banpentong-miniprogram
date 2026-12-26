-- 004 月度清单与结算数据
-- 正式 R 只取已发布清单版本；结算数据保留原始来源，通过版本关系求“有效集合”，不得把所有历史版本相加。

BEGIN;
SET search_path = bpt, public;

-- ---------- 月度清单 ----------
CREATE TABLE manifest (
  manifest_id         UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL,
  store_id            UUID NOT NULL,
  work_month          DATE NOT NULL CHECK (work_month = date_trunc('month', work_month)::date),
  current_version_id  UUID,
  row_version         BIGINT NOT NULL DEFAULT 1,
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, store_id, work_month),            -- 每月每店稳定身份
  UNIQUE (tenant_id, manifest_id)
);

CREATE TABLE manifest_version (
  manifest_version_id UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL,
  manifest_id         UUID NOT NULL,
  version_no          INTEGER NOT NULL CHECK (version_no >= 1),
  previous_version_id UUID REFERENCES manifest_version(manifest_version_id),
  status              TEXT NOT NULL CHECK (status IN ('CANDIDATE','PUBLISHED','FAILED','SUPERSEDED')),
  close_status        TEXT NOT NULL DEFAULT 'OPEN' CHECK (close_status IN ('OPEN','CLOSED','REVISED')),
  total_qty           plate_qty NOT NULL DEFAULT 0,
  created_by          UUID REFERENCES app_user(user_id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, manifest_id) REFERENCES manifest(tenant_id, manifest_id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (tenant_id, manifest_id, version_no),
  UNIQUE (tenant_id, manifest_version_id)
);
ALTER TABLE manifest ADD CONSTRAINT manifest_current_fk
  FOREIGN KEY (current_version_id) REFERENCES manifest_version(manifest_version_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE manifest_item (
  manifest_version_id UUID NOT NULL,
  tenant_id           UUID NOT NULL,
  item_version_id     UUID NOT NULL,
  bucket              TEXT NOT NULL CHECK (bucket IN ('FORMAL','PENDING_RULE','EXCLUDED','REWORK','CORRECTION')),  -- 互斥统计桶
  qty                 plate_qty NOT NULL,
  PRIMARY KEY (manifest_version_id, item_version_id),
  FOREIGN KEY (tenant_id, manifest_version_id) REFERENCES manifest_version(tenant_id, manifest_version_id),
  FOREIGN KEY (tenant_id, item_version_id)     REFERENCES work_item_version(tenant_id, item_version_id)
);

-- ---------- 结算（4S 店对方数据） ----------
CREATE TABLE settlement_batch (
  batch_id     UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL,
  store_id     UUID NOT NULL,
  period       DATE NOT NULL,
  source_type  TEXT NOT NULL CHECK (source_type IN ('MANUAL_ENTRY','FILE_IMPORT','OTHER')),
  raw_ref      UUID REFERENCES evidence_attachment(attachment_id),   -- 保留原始来源
  created_by   UUID REFERENCES app_user(user_id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, batch_id)
);

CREATE TABLE settlement_version (
  settlement_version_id UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL,
  batch_id      UUID NOT NULL,
  relation_type TEXT NOT NULL CHECK (relation_type IN ('INITIAL','REPLACE','INCREMENT','CORRECTION','REFINEMENT')),
  replaces_id   UUID REFERENCES settlement_version(settlement_version_id),
  is_effective  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES settlement_batch(tenant_id, batch_id),
  UNIQUE (tenant_id, settlement_version_id)
);

CREATE TABLE settlement_line (
  line_id               UUID PRIMARY KEY,
  tenant_id             UUID NOT NULL,
  settlement_version_id UUID NOT NULL,
  source_event_id       UUID NOT NULL,         -- 来源唯一所有者的锚点
  dimensions            JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 车辆/部件/项目等可选维度，允许只到总量粒度
  qty                   plate_qty_signed NOT NULL,
  FOREIGN KEY (tenant_id, settlement_version_id) REFERENCES settlement_version(tenant_id, settlement_version_id)
);
CREATE INDEX settlement_line_ver ON settlement_line (tenant_id, settlement_version_id, source_event_id);

COMMIT;
