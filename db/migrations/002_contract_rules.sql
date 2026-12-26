-- 002 合同规则：合同项目 / 规则不可变版本 / 部件 / 部件到规则映射
-- PRD §6：每门店独立规则；规则修改必须生成新版本；同一部件同一日期只映射一个合同项目；
-- 同一门店同一合同项目有效期不得重叠。

BEGIN;
SET search_path = bpt, public;

CREATE TABLE contract_project (
  project_id  UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL,
  store_id    UUID NOT NULL,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  clause_no   TEXT,                      -- 合同条款号
  status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  UNIQUE (tenant_id, store_id, code),
  UNIQUE (tenant_id, project_id)
);

-- 规则不可变版本；valid_during 为 [from, to)，to 为空表示长期有效
CREATE TABLE contract_rule_version (
  rule_version_id UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL,
  project_id      UUID NOT NULL,
  store_id        UUID NOT NULL,          -- 冗余，用于排他约束
  version_no      INTEGER NOT NULL CHECK (version_no >= 1),
  valid_during    DATERANGE NOT NULL,
  unit_price      NUMERIC(18,4) CHECK (unit_price >= 0),  -- 仅内部参考，不参与对账（PRD 6.8）
  created_by      UUID REFERENCES app_user(user_id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, project_id) REFERENCES contract_project(tenant_id, project_id),
  UNIQUE (tenant_id, project_id, version_no),
  UNIQUE (tenant_id, rule_version_id),
  EXCLUDE USING gist (project_id WITH =, valid_during WITH &&)
);

-- 部件：公共(tenant_id 为空)或租户自定义；历史使用后只停用
CREATE TABLE part (
  part_id        UUID PRIMARY KEY,
  tenant_id      UUID REFERENCES tenant(tenant_id),
  code           TEXT NOT NULL,
  name           TEXT NOT NULL,
  category_name  TEXT NOT NULL DEFAULT '其他部件',
  sort_no        INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX part_code_unique ON part (COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), code);

-- 部件 → 规则版本 映射及板块数
CREATE TABLE part_rule_mapping (
  mapping_id       UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL,
  rule_version_id  UUID NOT NULL,
  store_id         UUID NOT NULL,         -- 冗余
  part_id          UUID NOT NULL REFERENCES part(part_id),
  valid_during     DATERANGE NOT NULL,    -- 冗余自规则版本，用于“同部件同日期唯一命中”
  block_qty        plate_qty NOT NULL,    -- 服务器计算板块（整喷/局部/半喷不区分）
  is_special       BOOLEAN NOT NULL DEFAULT FALSE,   -- 特殊小件：合同约定但 4S 结算系统无对应项目
  photo_required   BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (NOT is_special OR photo_required),          -- 特殊小件必须拍照（PRD 7.9）
  FOREIGN KEY (tenant_id, rule_version_id) REFERENCES contract_rule_version(tenant_id, rule_version_id),
  UNIQUE (rule_version_id, part_id),
  EXCLUDE USING gist (store_id WITH =, part_id WITH =, valid_during WITH &&)
);
CREATE INDEX part_rule_mapping_lookup ON part_rule_mapping (tenant_id, store_id, part_id);

COMMIT;
