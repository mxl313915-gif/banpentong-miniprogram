-- 007 不可变保护与数据库角色
-- 版本行/事件/快照/派生结果一经写入不得 UPDATE/DELETE；更正通过追加新版本表达。
-- 根对象(work_record / manifest 等)的 current 指针与 row_version 可 UPDATE，仅限 CAS。

BEGIN;
SET search_path = bpt, public;

CREATE OR REPLACE FUNCTION prevent_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table %.% is append-only (% blocked)', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'contract_rule_version','part_rule_mapping',
    'work_record_revision','work_item_version',
    'evidence_attachment','evidence_link',
    'manifest_item','settlement_line',
    'baseline_version','baseline_adjustment','balance_migration_event','claim_migration_event',
    'calculation_result','allocation_line',
    'business_event','reconciliation_snapshot','snapshot_component',
    'validation_result','audit_log'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON bpt.%I FOR EACH ROW EXECUTE FUNCTION bpt.prevent_mutation()',
      t || '_immutable', t);
  END LOOP;
END $$;

-- 幂等记录：首次写入后仅允许一次性回填 response_*（NULL -> 值），请求哈希不可改
CREATE OR REPLACE FUNCTION idempotency_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'idempotency_record cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.request_hash <> OLD.request_hash OR NEW.actor_user_id <> OLD.actor_user_id THEN
    RAISE EXCEPTION 'idempotency_record request identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.response_status IS NOT NULL THEN
    RAISE EXCEPTION 'idempotency_record response already recorded' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER idempotency_record_guard BEFORE UPDATE OR DELETE ON idempotency_record
  FOR EACH ROW EXECUTE FUNCTION idempotency_guard();

-- ---------- 角色（密码与授权由部署环境设置；此处只定义权限边界） ----------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bpt_app') THEN
    CREATE ROLE bpt_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bpt_ledger_writer') THEN
    CREATE ROLE bpt_ledger_writer NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA bpt TO bpt_app, bpt_ledger_writer;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA bpt TO bpt_app;
-- 应用角色对追加写表仅 SELECT/INSERT（触发器之外再加一层权限保护）
REVOKE UPDATE, DELETE ON
  contract_rule_version, part_rule_mapping, work_record_revision, work_item_version,
  evidence_attachment, evidence_link, manifest_item, settlement_line,
  baseline_version, baseline_adjustment, balance_migration_event, claim_migration_event,
  calculation_result, allocation_line, business_event, reconciliation_snapshot,
  snapshot_component, validation_result, audit_log
FROM bpt_app;
GRANT INSERT, SELECT ON business_event, audit_log, reconciliation_snapshot, snapshot_component TO bpt_ledger_writer;
ALTER DEFAULT PRIVILEGES IN SCHEMA bpt GRANT USAGE ON SEQUENCES TO bpt_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA bpt TO bpt_app;

COMMIT;
