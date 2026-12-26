-- 008 第一阶段第1批：门店档案扩展 / 合同规则版本元信息与回溯截断 / 超期补录审批 / 部件行版本链
-- 依据：冻结 PRD V3.2 §5.1、§6.1–6.7、§8.1–8.4

BEGIN;
SET search_path = bpt, public;

-- ---------- 1. 门店档案补充字段（PRD §5.1） ----------
ALTER TABLE store
  ADD COLUMN IF NOT EXISTS brand           TEXT,   -- 所属汽车品牌（经销商自行输入）
  ADD COLUMN IF NOT EXISTS contact_info    TEXT,   -- 联系信息
  ADD COLUMN IF NOT EXISTS contract_info   TEXT,   -- 合同信息摘要
  ADD COLUMN IF NOT EXISTS business_owner  TEXT,   -- 业务负责人
  ADD COLUMN IF NOT EXISTS note            TEXT;

-- ---------- 2. 合同规则版本补充字段（PRD §6.1 / §6.3） ----------
ALTER TABLE contract_rule_version
  ADD COLUMN IF NOT EXISTS change_reason       TEXT,
  ADD COLUMN IF NOT EXISTS change_summary      TEXT,
  ADD COLUMN IF NOT EXISTS special_repeat_note TEXT;

-- PRD §6.5 回溯生效：允许在发布新版本时，将旧版本 valid_during 上界截断至新版本生效日前一天；
-- 其余所有业务字段（版本号、价格、板块数、部件映射等）依然严格不可变，且禁止 DELETE。
CREATE OR REPLACE FUNCTION contract_rule_truncation_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'table %.% is append-only (DELETE blocked)', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.rule_version_id IS DISTINCT FROM OLD.rule_version_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.store_id IS DISTINCT FROM OLD.store_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.unit_price IS DISTINCT FROM OLD.unit_price
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.change_reason IS DISTINCT FROM OLD.change_reason
     OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
     OR NEW.special_repeat_note IS DISTINCT FROM OLD.special_repeat_note THEN
    RAISE EXCEPTION 'contract_rule_version immutable columns cannot be modified'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF isempty(NEW.valid_during)
     OR lower(NEW.valid_during) IS DISTINCT FROM lower(OLD.valid_during)
     OR NOT (NEW.valid_during <@ OLD.valid_during)
     OR NEW.valid_during = OLD.valid_during THEN
    RAISE EXCEPTION 'contract_rule_version only permits shortening valid_during upper bound'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION part_rule_mapping_truncation_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'table %.% is append-only (DELETE blocked)', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.mapping_id IS DISTINCT FROM OLD.mapping_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.rule_version_id IS DISTINCT FROM OLD.rule_version_id
     OR NEW.store_id IS DISTINCT FROM OLD.store_id
     OR NEW.part_id IS DISTINCT FROM OLD.part_id
     OR NEW.block_qty IS DISTINCT FROM OLD.block_qty
     OR NEW.is_special IS DISTINCT FROM OLD.is_special
     OR NEW.photo_required IS DISTINCT FROM OLD.photo_required THEN
    RAISE EXCEPTION 'part_rule_mapping immutable columns cannot be modified'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF isempty(NEW.valid_during)
     OR lower(NEW.valid_during) IS DISTINCT FROM lower(OLD.valid_during)
     OR NOT (NEW.valid_during <@ OLD.valid_during)
     OR NEW.valid_during = OLD.valid_during THEN
    RAISE EXCEPTION 'part_rule_mapping only permits shortening valid_during upper bound'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contract_rule_version_immutable ON contract_rule_version;
CREATE TRIGGER contract_rule_version_immutable
  BEFORE UPDATE OR DELETE ON contract_rule_version
  FOR EACH ROW EXECUTE FUNCTION contract_rule_truncation_guard();

DROP TRIGGER IF EXISTS part_rule_mapping_immutable ON part_rule_mapping;
CREATE TRIGGER part_rule_mapping_immutable
  BEFORE UPDATE OR DELETE ON part_rule_mapping
  FOR EACH ROW EXECUTE FUNCTION part_rule_mapping_truncation_guard();

-- 最小权限：bpt_app 仅允许更新 valid_during 列，仍无 DELETE 与其他列 UPDATE 权限
GRANT UPDATE (valid_during) ON contract_rule_version, part_rule_mapping TO bpt_app;

-- ---------- 3. 超期补录（PRD §8.1 / §8.2）与版本链（PRD §8.4.1） ----------
ALTER TABLE work_record_revision
  ADD COLUMN IF NOT EXISTS is_backfill     BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS backfill_reason TEXT,
  ADD COLUMN IF NOT EXISTS backfill_status TEXT NOT NULL DEFAULT 'NONE'
    CHECK (backfill_status IN ('NONE','PENDING_APPROVAL','APPROVED','REJECTED')),
  ADD COLUMN IF NOT EXISTS approval_id     UUID REFERENCES approval(approval_id),
  ADD COLUMN IF NOT EXISTS revision_reason TEXT NOT NULL DEFAULT 'INITIAL';

ALTER TABLE work_record_revision
  DROP CONSTRAINT IF EXISTS wrr_backfill_reason_chk,
  ADD CONSTRAINT wrr_backfill_reason_chk CHECK (NOT is_backfill OR (backfill_reason IS NOT NULL AND char_length(trim(backfill_reason)) > 0));

CREATE INDEX IF NOT EXISTS wrr_backfill_pending
  ON work_record_revision (tenant_id, backfill_status) WHERE backfill_status = 'PENDING_APPROVAL';

ALTER TABLE work_item_version
  ADD COLUMN IF NOT EXISTS previous_item_version_id UUID REFERENCES work_item_version(item_version_id);

-- 审批表补充意见与对象元数据查询索引
ALTER TABLE approval
  ADD COLUMN IF NOT EXISTS comment TEXT;

CREATE INDEX IF NOT EXISTS approval_pending_lookup
  ON approval (tenant_id, result, created_at DESC);

COMMIT;
