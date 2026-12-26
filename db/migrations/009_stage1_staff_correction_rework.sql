-- 009 第一阶段第2批收口：员工邀请 / 无车牌VIN车辆身份照兜底 / 施工更正审批流 / 返工独立对象
-- 依据：冻结 PRD V3.2 §4、§7.2、§8.3–8.6、§9

BEGIN;
SET search_path = bpt, public;

-- ---------- 1. 员工邀请（PRD §4.2 / §4.6：老板生成邀请码并指定角色与授权门店） ----------
CREATE TABLE IF NOT EXISTS staff_invitation (
  invitation_id UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenant(tenant_id),
  invite_code   TEXT NOT NULL UNIQUE CHECK (char_length(invite_code) BETWEEN 6 AND 16),
  role          TEXT NOT NULL CHECK (role IN ('SALESPERSON','PAINTER','DEALER_OWNER')),
  store_ids     UUID[] NOT NULL CHECK (cardinality(store_ids) >= 1),
  invitee_name  TEXT,
  created_by    UUID NOT NULL REFERENCES app_user(user_id),
  expires_at    TIMESTAMPTZ NOT NULL,
  used_by       UUID REFERENCES app_user(user_id),
  used_at       TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_invitation_tenant ON staff_invitation (tenant_id, created_at DESC);

-- ---------- 2. 车辆身份照片兜底（PRD §7.2：无车牌无VIN时，须提供车辆身份照或维修工单号） ----------
ALTER TABLE work_record_revision
  ADD COLUMN IF NOT EXISTS vehicle_identity_photo_id UUID REFERENCES evidence_attachment(attachment_id);

-- 替换 003 中仅允许车牌/VIN 的旧检查约束
ALTER TABLE work_record_revision
  DROP CONSTRAINT IF EXISTS work_record_revision_check;

ALTER TABLE work_record_revision
  DROP CONSTRAINT IF EXISTS wrr_vehicle_identity_chk,
  ADD CONSTRAINT wrr_vehicle_identity_chk CHECK (
    license_plate_hash IS NOT NULL
    OR vin_hash IS NOT NULL
    OR vehicle_identity_photo_id IS NOT NULL
    OR (work_order_no IS NOT NULL AND char_length(trim(work_order_no)) > 0)
  );

-- ---------- 3. 已提交记录更正申请扩展（PRD §8.3 / §8.4） ----------
ALTER TABLE correction_request
  ADD COLUMN IF NOT EXISTS expected_row_version BIGINT,
  ADD COLUMN IF NOT EXISTS proposed_payload     JSONB,
  ADD COLUMN IF NOT EXISTS approval_id          UUID REFERENCES approval(approval_id),
  ADD COLUMN IF NOT EXISTS decided_by           UUID REFERENCES app_user(user_id),
  ADD COLUMN IF NOT EXISTS decided_at           TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS correction_request_record ON correction_request (tenant_id, work_record_id, created_at DESC);
CREATE INDEX IF NOT EXISTS correction_request_approval ON correction_request (tenant_id, approval_id) WHERE approval_id IS NOT NULL;

-- ---------- 4. 返工独立业务对象扩展（PRD §9.1–§9.5：关联原记录与多个原部件、保留核实轨迹、不计板块数） ----------
ALTER TABLE rework_record
  ALTER COLUMN original_item_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS work_record_id          UUID,
  ADD COLUMN IF NOT EXISTS store_id                UUID,
  ADD COLUMN IF NOT EXISTS rework_date             DATE,
  ADD COLUMN IF NOT EXISTS verify_status           TEXT NOT NULL DEFAULT 'PENDING_VERIFY'
    CHECK (verify_status IN ('PENDING_VERIFY','VERIFIED','CONVERTED_TO_NEW','CANCELLED')),
  ADD COLUMN IF NOT EXISTS verified_by             UUID REFERENCES app_user(user_id),
  ADD COLUMN IF NOT EXISTS verified_at             TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verify_comment          TEXT,
  ADD COLUMN IF NOT EXISTS original_record_voided  BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE rework_record
  DROP CONSTRAINT IF EXISTS rework_record_work_record_fk,
  ADD CONSTRAINT rework_record_work_record_fk
    FOREIGN KEY (tenant_id, work_record_id) REFERENCES work_record(tenant_id, work_record_id);

CREATE INDEX IF NOT EXISTS rework_record_work ON rework_record (tenant_id, work_record_id, created_at DESC);

-- 一次返工涉及的多个原施工部件（追加写不可变）
CREATE TABLE IF NOT EXISTS rework_item (
  rework_id         UUID NOT NULL REFERENCES rework_record(rework_id),
  tenant_id         UUID NOT NULL,
  original_item_id  UUID NOT NULL,
  part_id           UUID NOT NULL REFERENCES part(part_id),
  PRIMARY KEY (rework_id, original_item_id),
  FOREIGN KEY (tenant_id, original_item_id) REFERENCES work_item(tenant_id, work_item_id)
);

-- 返工照片关联（追加写不可变）
CREATE TABLE IF NOT EXISTS rework_photo (
  rework_id      UUID NOT NULL REFERENCES rework_record(rework_id),
  tenant_id      UUID NOT NULL,
  attachment_id  UUID NOT NULL,
  PRIMARY KEY (rework_id, attachment_id),
  FOREIGN KEY (tenant_id, attachment_id) REFERENCES evidence_attachment(tenant_id, attachment_id)
);

DROP TRIGGER IF EXISTS rework_item_immutable ON rework_item;
CREATE TRIGGER rework_item_immutable
  BEFORE UPDATE OR DELETE ON rework_item FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DROP TRIGGER IF EXISTS rework_photo_immutable ON rework_photo;
CREATE TRIGGER rework_photo_immutable
  BEFORE UPDATE OR DELETE ON rework_photo FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- 权限（保持 bpt_app 最小权限边界）
GRANT SELECT, INSERT, UPDATE ON staff_invitation TO bpt_app;
GRANT SELECT, INSERT ON rework_item, rework_photo TO bpt_app;

COMMIT;
