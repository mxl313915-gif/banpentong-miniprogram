-- 003 施工与证据：车辆 / 施工记录(稳定身份+不可变版本) / 部件行 / 证据 / 更正 / 返工 / 幂等
-- PRD §7：施工事实与正式清单分离；无有效合同规则时允许登记事实，板块数待定(PENDING_RULE)，不进入正式清单。
-- 提交后只追加版本，不 UPDATE 既有版本行（见 007 不可变保护）。

BEGIN;
SET search_path = bpt, public;

-- ---------- 车辆（不因车牌相同自动合并） ----------
CREATE TABLE vehicle (
  vehicle_id  UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenant(tenant_id),
  brand       TEXT,
  model       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, vehicle_id)
);

CREATE TABLE vehicle_identifier (
  identifier_id    UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  vehicle_id       UUID NOT NULL,
  id_type          TEXT NOT NULL CHECK (id_type IN ('LICENSE_PLATE','VIN','WORK_ORDER','PHOTO_REF')),
  normalized_hash  BYTEA NOT NULL,        -- 受控标准化哈希，用于搜索
  value_cipher     BYTEA,                 -- 字段级加密密文，日志禁止明文
  valid_during     DATERANGE NOT NULL DEFAULT daterange(CURRENT_DATE, NULL),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, vehicle_id) REFERENCES vehicle(tenant_id, vehicle_id)
);
CREATE INDEX vehicle_identifier_search ON vehicle_identifier (tenant_id, id_type, normalized_hash);

-- ---------- 施工记录 ----------
CREATE TABLE work_record (
  work_record_id      UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL,
  store_id            UUID NOT NULL,
  serial_no           BIGINT GENERATED ALWAYS AS IDENTITY,
  painter_user_id     UUID NOT NULL REFERENCES app_user(user_id),
  submitted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  current_revision_id UUID,                          -- 当前指针，CAS 切换
  row_version         BIGINT NOT NULL DEFAULT 1,
  lifecycle_status    TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (lifecycle_status IN ('ACTIVE','VOIDED')),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, work_record_id)
);
CREATE INDEX work_record_painter ON work_record (tenant_id, painter_user_id, submitted_at DESC);
CREATE INDEX work_record_store   ON work_record (tenant_id, store_id, submitted_at DESC);

CREATE TABLE work_record_revision (
  revision_id        UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL,
  work_record_id     UUID NOT NULL,
  version_no         INTEGER NOT NULL CHECK (version_no >= 1),
  previous_revision_id UUID REFERENCES work_record_revision(revision_id),
  vehicle_id         UUID,
  license_plate_hash BYTEA,
  license_plate_cipher BYTEA,
  vin_hash           BYTEA,
  vin_cipher         BYTEA,
  work_order_no      TEXT,
  completed_date     DATE NOT NULL,                  -- 漆工完成喷漆并抛光、达到准备交付状态的日期
  -- 注意：date_trunc(...) 对 date 会隐式转 timestamptz，非 immutable，不能用于生成列；改用纯日期算术
  completion_month   DATE GENERATED ALWAYS AS (completed_date - (EXTRACT(DAY FROM completed_date)::int - 1)) STORED,
  fact_status        TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (fact_status IN ('SUBMITTED','CORRECTED','VOIDED')),
  calc_status        TEXT NOT NULL CHECK (calc_status IN ('CALCULATED','PENDING_RULE')),
  panel_total        plate_qty,                      -- 仅已匹配规则的部件之和；PENDING_RULE 且无匹配时为 NULL
  note               TEXT,
  client_preview_qty TEXT,                           -- 前端预览值，仅审计，不参与计算
  created_by         UUID NOT NULL REFERENCES app_user(user_id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, work_record_id) REFERENCES work_record(tenant_id, work_record_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, vehicle_id) REFERENCES vehicle(tenant_id, vehicle_id),
  UNIQUE (tenant_id, work_record_id, version_no),
  UNIQUE (tenant_id, revision_id),
  CHECK (license_plate_hash IS NOT NULL OR vin_hash IS NOT NULL)   -- 车牌与 VIN 至少其一
);
CREATE INDEX wrr_month ON work_record_revision (tenant_id, completion_month, calc_status);
CREATE INDEX wrr_plate ON work_record_revision (tenant_id, license_plate_hash);
CREATE INDEX wrr_vin   ON work_record_revision (tenant_id, vin_hash);

ALTER TABLE work_record
  ADD CONSTRAINT work_record_current_revision_fk
  FOREIGN KEY (current_revision_id) REFERENCES work_record_revision(revision_id) DEFERRABLE INITIALLY DEFERRED;

-- ---------- 部件行（清单准入粒度） ----------
CREATE TABLE work_item (
  work_item_id        UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL,
  work_record_id      UUID NOT NULL,
  current_version_id  UUID,
  row_version         BIGINT NOT NULL DEFAULT 1,
  FOREIGN KEY (tenant_id, work_record_id) REFERENCES work_record(tenant_id, work_record_id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (tenant_id, work_item_id)
);

CREATE TABLE work_item_version (
  item_version_id   UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL,
  work_item_id      UUID NOT NULL,
  revision_id       UUID NOT NULL,
  version_no        INTEGER NOT NULL CHECK (version_no >= 1),
  part_id           UUID NOT NULL REFERENCES part(part_id),
  rule_version_id   UUID REFERENCES contract_rule_version(rule_version_id),   -- 命中的规则版本；无有效规则时为 NULL
  mapping_id        UUID REFERENCES part_rule_mapping(mapping_id),
  rule_status       TEXT NOT NULL CHECK (rule_status IN ('MATCHED','NO_EFFECTIVE_RULE')),
  block_qty         plate_qty,                  -- 服务端计算；无规则为 NULL（待定）
  is_special        BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_status   TEXT NOT NULL DEFAULT 'NO_PHOTO_EVIDENCE' CHECK (evidence_status IN ('HAS_PHOTO','NO_PHOTO_EVIDENCE','PHOTO_REQUIRED_MISSING')),
  fact_status       TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (fact_status IN ('SUBMITTED','CORRECTED','VOIDED')),
  admission_status  TEXT NOT NULL DEFAULT 'PENDING' CHECK (admission_status IN ('PENDING','ADMITTED','EXCLUDED','CANDIDATE')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, work_item_id) REFERENCES work_item(tenant_id, work_item_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, revision_id)  REFERENCES work_record_revision(tenant_id, revision_id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (tenant_id, work_item_id, version_no),
  UNIQUE (tenant_id, item_version_id),
  CHECK ((rule_status = 'MATCHED' AND rule_version_id IS NOT NULL AND block_qty IS NOT NULL)
      OR (rule_status = 'NO_EFFECTIVE_RULE' AND rule_version_id IS NULL AND block_qty IS NULL)),
  -- 已匹配的特殊小件在提交时必须已有照片（服务层保证，库层兜底）
  CHECK (NOT (rule_status = 'MATCHED' AND is_special AND evidence_status = 'NO_PHOTO_EVIDENCE'))
);
CREATE INDEX wiv_revision ON work_item_version (tenant_id, revision_id);
CREATE INDEX wiv_rule     ON work_item_version (tenant_id, rule_version_id) WHERE rule_version_id IS NOT NULL;

ALTER TABLE work_item
  ADD CONSTRAINT work_item_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES work_item_version(item_version_id) DEFERRABLE INITIALLY DEFERRED;

-- ---------- 证据 ----------
CREATE TABLE evidence_attachment (
  attachment_id  UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  store_id       UUID NOT NULL,
  object_key     TEXT NOT NULL,                 -- 私有桶对象键，不存临时 URL
  content_sha256 BYTEA NOT NULL CHECK (octet_length(content_sha256) = 32),
  byte_length    BIGINT NOT NULL CHECK (byte_length > 0),
  media_type     TEXT NOT NULL,
  uploaded_by    UUID NOT NULL REFERENCES app_user(user_id),
  uploaded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),   -- 服务器上传时间，不得冒充拍摄时间
  captured_at    TIMESTAMPTZ,                          -- 仅 EXIF 可得时记录
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, attachment_id)
);

CREATE TABLE evidence_link (
  link_id        UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  attachment_id  UUID NOT NULL,
  work_item_id   UUID NOT NULL,
  evidence_type  TEXT NOT NULL CHECK (evidence_type IN ('VEHICLE_IDENTITY','PART_DETAIL','COMBINED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, attachment_id) REFERENCES evidence_attachment(tenant_id, attachment_id),
  FOREIGN KEY (tenant_id, work_item_id)  REFERENCES work_item(tenant_id, work_item_id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (attachment_id, work_item_id)            -- 一图可关联多个小件
);

-- ---------- 更正 / 返工 ----------
CREATE TABLE correction_request (
  request_id        UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL,
  work_record_id    UUID NOT NULL,
  before_revision_id UUID NOT NULL REFERENCES work_record_revision(revision_id),
  after_revision_id  UUID REFERENCES work_record_revision(revision_id),
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','APPLIED','FAILED')),
  applicant_id      UUID NOT NULL REFERENCES app_user(user_id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, work_record_id) REFERENCES work_record(tenant_id, work_record_id)
);

CREATE TABLE rework_record (
  rework_id         UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL,
  original_item_id  UUID NOT NULL,
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  created_by        UUID NOT NULL REFERENCES app_user(user_id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, original_item_id) REFERENCES work_item(tenant_id, work_item_id)   -- 返工不重复计费
);

-- ---------- 幂等记录（命令标准管道：tenant + operation_type + key） ----------
CREATE TABLE idempotency_record (
  tenant_id        UUID NOT NULL,
  operation_type   TEXT NOT NULL,                  -- 例：WORK_RECORD_CREATE
  idempotency_key  TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 64),
  request_hash     BYTEA NOT NULL,                 -- 规范化请求体 SHA-256（不含 key 本身）
  actor_user_id    UUID NOT NULL REFERENCES app_user(user_id),
  response_status  SMALLINT,
  response_ref     UUID,                           -- 指向首次结果对象，如 work_record_id
  response_body    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operation_type, idempotency_key)
);

COMMIT;
