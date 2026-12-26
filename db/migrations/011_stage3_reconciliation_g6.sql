-- 011 第三阶段：对账计算引擎（PRD 第13–15章 + G5 formal_engine）与 G6 发布快照双摘要/哈希链（v1.1）
-- 说明：严禁修改既有迁移 001–010；本迁移以顺延方式补齐 005/006 的 Stage 3 运行列，并正式集成经
--       G6-LEGACY-REM-001 实测通过的 G6 RFC8785 JCS + SHA-256 双摘要与链式校验能力。

BEGIN;
SET search_path = bpt, public;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- 1. G6 摘要域 ----------
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'bpt' AND t.typname = 'sha256_hex'
  ) THEN
    CREATE DOMAIN bpt.sha256_hex AS TEXT CHECK (VALUE ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

-- ---------- 2. 005 对账表运行扩展（保持原有列与约束完全兼容） ----------
ALTER TABLE reconciliation_scope
  ADD COLUMN IF NOT EXISTS title       TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS work_months TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS created_by  UUID REFERENCES app_user(user_id),
  ADD COLUMN IF NOT EXISTS created_at  TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE scope_version
  ADD COLUMN IF NOT EXISTS work_months TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS created_by  UUID REFERENCES app_user(user_id);

ALTER TABLE baseline_version
  ADD COLUMN IF NOT EXISTS note       TEXT,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES app_user(user_id);

ALTER TABLE balance_pool_version
  ADD COLUMN IF NOT EXISTS reason     TEXT,
  ADD COLUMN IF NOT EXISTS source_ref JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES app_user(user_id);

-- 余额池版本追加不可变（迁移必须追加 version_no + 1 + 写 balance_migration_event）
DROP TRIGGER IF EXISTS balance_pool_version_immutable ON balance_pool_version;
CREATE TRIGGER balance_pool_version_immutable
  BEFORE UPDATE OR DELETE ON balance_pool_version FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
REVOKE UPDATE, DELETE ON balance_pool_version FROM bpt_app;

ALTER TABLE discrepancy_item
  ADD COLUMN IF NOT EXISTS title         TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reason        TEXT,
  ADD COLUMN IF NOT EXISTS created_order INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS abandoned_qty plate_qty NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status        TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN','RESOLVED','ABANDONED')),
  ADD COLUMN IF NOT EXISTS created_by    UUID REFERENCES app_user(user_id);

ALTER TABLE discrepancy_leaf
  ADD COLUMN IF NOT EXISTS title         TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reason        TEXT,
  ADD COLUMN IF NOT EXISTS created_order INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS capacity_qty  plate_qty NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS abandoned_qty plate_qty NOT NULL DEFAULT 0;

ALTER TABLE conversion_event
  ADD COLUMN IF NOT EXISTS store_id          UUID,
  ADD COLUMN IF NOT EXISTS target_scope_id   UUID,
  ADD COLUMN IF NOT EXISTS source_scope_ids  UUID[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS e_inh_history     plate_qty NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS e_perf_cumulative plate_qty NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS result_payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_by        UUID REFERENCES app_user(user_id);

ALTER TABLE calculation_run
  ADD COLUMN IF NOT EXISTS input_fingerprint       TEXT,
  ADD COLUMN IF NOT EXISTS canonical_result_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS created_by              UUID REFERENCES app_user(user_id);

-- 预置冻结 G5 计算规则版本（BPT-CALC-G5-1.0.0-rc2）
INSERT INTO calculation_rule_version (rule_id, semantic_version, formula_hash)
VALUES (
  '00000000-0000-7000-8000-000000000501',
  'BPT-CALC-G5-1.0.0-rc2',
  digest('BPT-CALC-G5-1.0.0-rc2|ADR-007-V1.1|E+P=max(K,0);P-N=R-S;N=(T-E)+max(-K,0)', 'sha256')
) ON CONFLICT (semantic_version) DO NOTHING;

-- ---------- 3. 006 校验与快照表扩展以对接 G6 双摘要 ----------
ALTER TABLE validation_run
  ADD COLUMN IF NOT EXISTS calculation_run_id UUID;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'validation_run_tenant_id_uq'
  ) THEN
    ALTER TABLE validation_run ADD CONSTRAINT validation_run_tenant_id_uq UNIQUE (tenant_id, validation_run_id);
  END IF;
END $$;

ALTER TABLE reconciliation_snapshot
  ADD COLUMN IF NOT EXISTS scope_id              UUID,
  ADD COLUMN IF NOT EXISTS scope_version_id      UUID,
  ADD COLUMN IF NOT EXISTS leaf_set_id           UUID,
  ADD COLUMN IF NOT EXISTS allocation_version_id UUID,
  ADD COLUMN IF NOT EXISTS snapshot_version      BIGINT,
  ADD COLUMN IF NOT EXISTS content_schema        TEXT NOT NULL DEFAULT 'bpt.snapshot.content/1.0',
  ADD COLUMN IF NOT EXISTS content_hash_hex      bpt.sha256_hex,
  ADD COLUMN IF NOT EXISTS envelope_hash_hex     bpt.sha256_hex,
  ADD COLUMN IF NOT EXISTS previous_hash_hex     bpt.sha256_hex;

-- ---------- 4. G6 RFC8785 JCS + SHA-256 双摘要函数与不可变链（v1.1 实测修复版） ----------
CREATE OR REPLACE FUNCTION bpt.g6_utf16_sort_key(p_text text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog AS $$
  SELECT COALESCE(string_agg(
    CASE
      WHEN cp <= 65535 THEN lpad(to_hex(cp), 4, '0')
      ELSE lpad(to_hex(55296 + ((cp - 65536) >> 10)), 4, '0')
        || lpad(to_hex(56320 + ((cp - 65536) & 1023)), 4, '0')
    END,
    '' ORDER BY i
  ), '')
  FROM (
    SELECT i, ascii(substr(p_text, i, 1)) AS cp
    FROM generate_series(1, char_length(p_text)) AS g(i)
  ) s;
$$;

CREATE OR REPLACE FUNCTION bpt.g6_jcs_text(p_value jsonb)
RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, bpt AS $$
DECLARE
  v_type text := jsonb_typeof(p_value);
  v_result text;
BEGIN
  CASE v_type
    WHEN 'null' THEN RETURN 'null';
    WHEN 'boolean' THEN RETURN p_value::text;
    WHEN 'string' THEN RETURN to_jsonb(p_value #>> '{}')::text;
    WHEN 'number' THEN
      RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='G6_JSON_NUMBER_FORBIDDEN_USE_CANONICAL_STRING';
    WHEN 'array' THEN
      SELECT '[' || COALESCE(string_agg(bpt.g6_jcs_text(a.value), ',' ORDER BY a.ordinality), '') || ']'
        INTO v_result
        FROM jsonb_array_elements(p_value) WITH ORDINALITY AS a(value, ordinality);
      RETURN v_result;
    WHEN 'object' THEN
      SELECT '{' || COALESCE(string_agg(
        to_jsonb(e.key)::text || ':' || bpt.g6_jcs_text(e.value),
        ',' ORDER BY bpt.g6_utf16_sort_key(e.key)
      ), '') || '}'
        INTO v_result
        FROM jsonb_each(p_value) AS e(key, value);
      RETURN v_result;
    ELSE
      RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='G6_JSON_TYPE_FORBIDDEN';
  END CASE;
END $$;

-- v1.1 修复：显式包含 bpt, public 以兼容 pgcrypto 安装在 bpt 或 public schema 两种环境
CREATE OR REPLACE FUNCTION bpt.g6_sha256_hex(p_text text)
RETURNS bpt.sha256_hex
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, bpt, public AS $$
  SELECT encode(digest(convert_to(p_text, 'UTF8'), 'sha256'), 'hex')::bpt.sha256_hex;
$$;

CREATE TABLE IF NOT EXISTS bpt.g6_snapshot_hash_record (
  tenant_id               uuid NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by              uuid NOT NULL,
  snapshot_id             uuid NOT NULL,
  publication_object_type text NOT NULL CHECK (publication_object_type = 'reconciliation_scope'),
  publication_object_id   uuid NOT NULL,
  snapshot_version        bigint NOT NULL CHECK (snapshot_version > 0),
  validation_run_id       uuid NOT NULL,
  content_schema          text NOT NULL CHECK (content_schema = 'bpt.snapshot.content/1.0'),
  envelope_schema         text NOT NULL CHECK (envelope_schema = 'bpt.snapshot.envelope/1.0'),
  canonicalization        text NOT NULL CHECK (canonicalization = 'RFC8785'),
  hash_algorithm          text NOT NULL CHECK (hash_algorithm = 'SHA-256'),
  content                 jsonb NOT NULL,
  content_jcs             text NOT NULL,
  content_hash            bpt.sha256_hex NOT NULL,
  previous_hash           bpt.sha256_hex,
  published_at            timestamptz NOT NULL,
  published_by            uuid NOT NULL,
  envelope_jcs            text NOT NULL,
  envelope_hash           bpt.sha256_hex NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id),
  FOREIGN KEY (tenant_id, snapshot_id) REFERENCES bpt.reconciliation_snapshot(tenant_id, snapshot_id),
  FOREIGN KEY (tenant_id, publication_object_id) REFERENCES bpt.reconciliation_scope(tenant_id, scope_id),
  FOREIGN KEY (tenant_id, validation_run_id) REFERENCES bpt.validation_run(tenant_id, validation_run_id),
  UNIQUE (tenant_id, publication_object_type, publication_object_id, snapshot_version),
  UNIQUE (tenant_id, publication_object_type, publication_object_id, envelope_hash),
  CHECK (octet_length(convert_to(content_jcs, 'UTF8')) > 0),
  CHECK (octet_length(convert_to(envelope_jcs, 'UTF8')) > 0)
);

CREATE INDEX IF NOT EXISTS g6_snapshot_chain_lookup_idx
  ON bpt.g6_snapshot_hash_record (
    tenant_id, publication_object_type, publication_object_id, snapshot_version DESC
  );

CREATE OR REPLACE FUNCTION bpt.g6_reject_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bpt AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='P4808', MESSAGE='G6_SNAPSHOT_IMMUTABLE';
END $$;

DROP TRIGGER IF EXISTS g6_hash_record_immutable ON bpt.g6_snapshot_hash_record;
CREATE TRIGGER g6_hash_record_immutable
  BEFORE UPDATE OR DELETE ON bpt.g6_snapshot_hash_record
  FOR EACH ROW EXECUTE FUNCTION bpt.g6_reject_snapshot_mutation();

CREATE OR REPLACE FUNCTION bpt.g6_envelope_preimage(
  p_tenant_id uuid,
  p_publication_object_type text,
  p_publication_object_id uuid,
  p_snapshot_id uuid,
  p_snapshot_version bigint,
  p_published_at timestamptz,
  p_published_by uuid,
  p_previous_hash bpt.sha256_hex,
  p_content_hash bpt.sha256_hex,
  p_content jsonb
) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'canonicalization', 'RFC8785',
    'content', p_content,
    'content_hash', p_content_hash::text,
    'content_schema', 'bpt.snapshot.content/1.0',
    'envelope_schema', 'bpt.snapshot.envelope/1.0',
    'hash_algorithm', 'SHA-256',
    'previous_hash', CASE WHEN p_previous_hash IS NULL THEN 'null'::jsonb ELSE to_jsonb(p_previous_hash::text) END,
    'publication_object', jsonb_build_object('id', p_publication_object_id::text, 'type', p_publication_object_type),
    'published_at', to_char(p_published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'published_by', p_published_by::text,
    'snapshot_id', p_snapshot_id::text,
    'snapshot_version', p_snapshot_version::text,
    'tenant_id', p_tenant_id::text
  );
$$;

-- 发布入口：锁定“租户+发布对象”分区、核验校验门禁与前链哈希、复算双摘要并原子写入
CREATE OR REPLACE FUNCTION bpt.g6_publish_snapshot(
  p_tenant_id uuid,
  p_publication_object_type text,
  p_publication_object_id uuid,
  p_snapshot_id uuid,
  p_snapshot_version bigint,
  p_validation_run_id uuid,
  p_published_at timestamptz,
  p_published_by uuid,
  p_expected_previous_hash bpt.sha256_hex,
  p_content jsonb
) RETURNS TABLE(content_hash bpt.sha256_hex, envelope_hash bpt.sha256_hex)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, bpt AS $$
DECLARE
  v_prev_version bigint;
  v_prev_hash bpt.sha256_hex;
  v_validation_status text;
  v_validation_run uuid;
  v_store_id uuid;
  v_content_jcs text;
  v_content_hash bpt.sha256_hex;
  v_envelope jsonb;
  v_envelope_jcs text;
  v_envelope_hash bpt.sha256_hex;
  v_scope_version_id uuid;
  v_run_id uuid;
  v_leaf_set_id uuid;
  v_allocation_version_id uuid;
BEGIN
  IF current_setting('bpt.tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='TENANT_CONTEXT_MISMATCH';
  END IF;
  IF p_publication_object_type <> 'reconciliation_scope' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='G6_PUBLICATION_OBJECT_TYPE_INVALID';
  END IF;
  IF (p_content #>> '{scope,scope_id}')::uuid IS DISTINCT FROM p_publication_object_id THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='G6_SCOPE_ID_MISMATCH';
  END IF;

  SELECT store_id INTO v_store_id
    FROM bpt.reconciliation_scope
   WHERE tenant_id = p_tenant_id AND scope_id = p_publication_object_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='G6_SCOPE_NOT_FOUND';
  END IF;

  v_scope_version_id := (p_content #>> '{scope,scope_version_id}')::uuid;
  v_run_id := (p_content #>> '{input_versions,run_id}')::uuid;
  v_leaf_set_id := (p_content #>> '{input_versions,leaf_set_id}')::uuid;
  v_allocation_version_id := (p_content #>> '{input_versions,allocation_version_id}')::uuid;

  SELECT status, calculation_run_id INTO v_validation_status, v_validation_run
    FROM bpt.validation_run
   WHERE tenant_id = p_tenant_id AND validation_run_id = p_validation_run_id
   FOR SHARE;
  IF NOT FOUND OR v_validation_status <> 'PASS' OR v_validation_run IS DISTINCT FROM v_run_id THEN
    RAISE EXCEPTION USING ERRCODE='P4801', MESSAGE='G6_VALIDATION_GATE_NOT_PASS';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text || ':' || p_publication_object_type || ':' || p_publication_object_id::text, 0
  ));
  SELECT r.snapshot_version, r.envelope_hash INTO v_prev_version, v_prev_hash
    FROM bpt.g6_snapshot_hash_record r
   WHERE r.tenant_id = p_tenant_id
     AND r.publication_object_type = p_publication_object_type
     AND r.publication_object_id = p_publication_object_id
   ORDER BY r.snapshot_version DESC LIMIT 1 FOR UPDATE;

  IF NOT FOUND THEN
    IF p_snapshot_version <> 1 OR p_expected_previous_hash IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='P4802', MESSAGE='G6_FIRST_RECORD_REQUIRES_VERSION_1_AND_NULL_PREVIOUS';
    END IF;
    v_prev_hash := NULL;
  ELSE
    IF p_snapshot_version <> v_prev_version + 1 THEN
      RAISE EXCEPTION USING ERRCODE='P4803', MESSAGE='G6_VERSION_GAP';
    END IF;
    IF p_expected_previous_hash IS DISTINCT FROM v_prev_hash THEN
      RAISE EXCEPTION USING ERRCODE='P4804', MESSAGE='G6_PREVIOUS_HASH_MISMATCH';
    END IF;
  END IF;

  v_content_jcs := bpt.g6_jcs_text(p_content);
  v_content_hash := bpt.g6_sha256_hex(v_content_jcs);
  v_envelope := bpt.g6_envelope_preimage(
    p_tenant_id, p_publication_object_type, p_publication_object_id, p_snapshot_id,
    p_snapshot_version, p_published_at, p_published_by, v_prev_hash, v_content_hash, p_content
  );
  v_envelope_jcs := bpt.g6_jcs_text(v_envelope);
  v_envelope_hash := bpt.g6_sha256_hex(v_envelope_jcs);

  INSERT INTO bpt.reconciliation_snapshot (
    snapshot_id, tenant_id, store_id, run_id,
    scope_id, scope_version_id, leaf_set_id, allocation_version_id, snapshot_version, content_schema,
    content_hash, envelope_hash, previous_hash,
    content_hash_hex, envelope_hash_hex, previous_hash_hex,
    published_at, published_by
  ) VALUES (
    p_snapshot_id, p_tenant_id, v_store_id, v_run_id,
    p_publication_object_id, v_scope_version_id, v_leaf_set_id, v_allocation_version_id, p_snapshot_version, 'bpt.snapshot.content/1.0',
    decode(v_content_hash::text, 'hex'), decode(v_envelope_hash::text, 'hex'),
    CASE WHEN v_prev_hash IS NULL THEN NULL ELSE decode(v_prev_hash::text, 'hex') END,
    v_content_hash, v_envelope_hash, v_prev_hash,
    p_published_at, p_published_by
  );

  INSERT INTO bpt.g6_snapshot_hash_record (
    tenant_id, created_by, snapshot_id, publication_object_type, publication_object_id, snapshot_version,
    validation_run_id, content_schema, envelope_schema, canonicalization, hash_algorithm, content, content_jcs,
    content_hash, previous_hash, published_at, published_by, envelope_jcs, envelope_hash
  ) VALUES (
    p_tenant_id, p_published_by, p_snapshot_id, p_publication_object_type, p_publication_object_id, p_snapshot_version,
    p_validation_run_id, 'bpt.snapshot.content/1.0', 'bpt.snapshot.envelope/1.0', 'RFC8785', 'SHA-256', p_content,
    v_content_jcs, v_content_hash, v_prev_hash, p_published_at, p_published_by, v_envelope_jcs, v_envelope_hash
  );

  RETURN QUERY SELECT v_content_hash, v_envelope_hash;
END $$;

-- 链式全量回放校验：逐条复算 content_jcs/content_hash/envelope_jcs/envelope_hash 与 previous_hash 链
CREATE OR REPLACE FUNCTION bpt.g6_verify_snapshot_chain(
  p_tenant_id uuid,
  p_publication_object_type text,
  p_publication_object_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, bpt AS $$
DECLARE
  r bpt.g6_snapshot_hash_record%ROWTYPE;
  v_expected_previous bpt.sha256_hex := NULL;
  v_expected_version bigint := 1;
  v_content_jcs text;
  v_content_hash bpt.sha256_hex;
  v_envelope_jcs text;
  v_envelope_hash bpt.sha256_hex;
  v_count bigint := 0;
BEGIN
  IF current_setting('bpt.tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='TENANT_CONTEXT_MISMATCH';
  END IF;
  FOR r IN
    SELECT * FROM bpt.g6_snapshot_hash_record
     WHERE tenant_id = p_tenant_id
       AND publication_object_type = p_publication_object_type
       AND publication_object_id = p_publication_object_id
     ORDER BY snapshot_version
  LOOP
    IF r.snapshot_version <> v_expected_version THEN
      RAISE EXCEPTION USING ERRCODE='P4803', MESSAGE='G6_VERSION_GAP';
    END IF;
    IF r.previous_hash IS DISTINCT FROM v_expected_previous THEN
      RAISE EXCEPTION USING ERRCODE='P4804', MESSAGE='G6_PREVIOUS_HASH_MISMATCH';
    END IF;
    v_content_jcs := bpt.g6_jcs_text(r.content);
    IF v_content_jcs IS DISTINCT FROM r.content_jcs THEN
      RAISE EXCEPTION USING ERRCODE='P4805', MESSAGE='G6_CONTENT_JCS_MISMATCH';
    END IF;
    v_content_hash := bpt.g6_sha256_hex(v_content_jcs);
    IF v_content_hash IS DISTINCT FROM r.content_hash THEN
      RAISE EXCEPTION USING ERRCODE='P4806', MESSAGE='G6_CONTENT_HASH_MISMATCH';
    END IF;
    v_envelope_jcs := bpt.g6_jcs_text(bpt.g6_envelope_preimage(
      r.tenant_id, r.publication_object_type, r.publication_object_id, r.snapshot_id,
      r.snapshot_version, r.published_at, r.published_by, r.previous_hash, r.content_hash, r.content
    ));
    IF v_envelope_jcs IS DISTINCT FROM r.envelope_jcs THEN
      RAISE EXCEPTION USING ERRCODE='P4807', MESSAGE='G6_ENVELOPE_JCS_MISMATCH';
    END IF;
    v_envelope_hash := bpt.g6_sha256_hex(v_envelope_jcs);
    IF v_envelope_hash IS DISTINCT FROM r.envelope_hash THEN
      RAISE EXCEPTION USING ERRCODE='P4809', MESSAGE='G6_ENVELOPE_HASH_MISMATCH';
    END IF;
    v_expected_previous := r.envelope_hash;
    v_expected_version := v_expected_version + 1;
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object(
    'status', 'PASS',
    'records', v_count::text,
    'last_envelope_hash',
    CASE WHEN v_expected_previous IS NULL THEN 'null'::jsonb ELSE to_jsonb(v_expected_previous::text) END
  );
END $$;

-- 最小权限：应用仅可通过 g6_publish_snapshot 发布，严禁直接写/改/删 g6_snapshot_hash_record
REVOKE INSERT, UPDATE, DELETE ON bpt.g6_snapshot_hash_record FROM bpt_app, bpt_ledger_writer;
GRANT SELECT ON bpt.g6_snapshot_hash_record TO bpt_app, bpt_ledger_writer;
GRANT EXECUTE ON FUNCTION bpt.g6_publish_snapshot(uuid, text, uuid, uuid, bigint, uuid, timestamptz, uuid, bpt.sha256_hex, jsonb) TO bpt_app;
GRANT EXECUTE ON FUNCTION bpt.g6_verify_snapshot_chain(uuid, text, uuid) TO bpt_app;

COMMIT;
