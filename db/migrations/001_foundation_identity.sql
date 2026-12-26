-- 钣喷通 第一阶段 PostgreSQL 16 DDL
-- 001 基础：扩展 / 数量类型 / 租户 / 用户 / 门店 / 授权 / 会话
-- 设计依据：BPT-TECH-ARCH-DB-001 V1.0 §2、§3；ADR-007（板块数 NUMERIC(24,6)）
-- 约定：主键 UUIDv7 由应用层生成；所有租户业务表含 tenant_id；时间 TIMESTAMPTZ(UTC)；业务日期 DATE。
-- 注意：设计文档原写 NUMERIC(18,4)，已被项目负责人确认的 ADR-007 取代为 NUMERIC(24,6)。

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;   -- daterange EXCLUDE 约束需要

CREATE SCHEMA IF NOT EXISTS bpt;
SET search_path = bpt, public;

-- ---------- 数量域 ----------
-- 正式板块数：精确定点，禁止 float。通常 >= 0；有符号字段使用 plate_qty_signed。
CREATE DOMAIN plate_qty        AS NUMERIC(24,6) CHECK (VALUE >= 0);
CREATE DOMAIN plate_qty_signed AS NUMERIC(24,6);

-- ---------- 租户（经销商数据空间） ----------
CREATE TABLE tenant (
  tenant_id   UUID PRIMARY KEY,
  name        TEXT        NOT NULL,
  status      TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 用户（PII 分离：手机号仅存哈希；明文/密文放 app_user_pii） ----------
CREATE TABLE app_user (
  user_id        UUID PRIMARY KEY,
  wx_openid_hash BYTEA UNIQUE,                 -- 标准化哈希，用于登录匹配
  mobile_hash    BYTEA UNIQUE,
  display_name   TEXT        NOT NULL,
  status         TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE app_user_pii (
  user_id         UUID PRIMARY KEY REFERENCES app_user(user_id),
  mobile_cipher   BYTEA,                        -- 字段级加密密文
  key_id          TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 用户在某经销商下的成员身份与角色
CREATE TABLE tenant_member (
  tenant_id  UUID NOT NULL REFERENCES tenant(tenant_id),
  user_id    UUID NOT NULL REFERENCES app_user(user_id),
  role       TEXT NOT NULL CHECK (role IN ('DEALER_OWNER','SALESPERSON','PAINTER','STORE_STAFF')),
  status     TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, role)
);

-- ---------- 门店 / 合作主体 ----------
CREATE TABLE store (
  store_id          UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenant(tenant_id),
  name              TEXT NOT NULL,
  address           TEXT,
  cooperation_mode  TEXT NOT NULL CHECK (cooperation_mode IN ('BIG_PACKAGE','OTHER')),  -- 第一阶段优先大包门店
  subject_version   INTEGER NOT NULL DEFAULT 1,   -- 主体变更时新建合作关系，不覆盖
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, store_id)
);

-- 门店主体（老板变更/结算主体变化 → 新增一行，旧行 valid_to 关闭）
CREATE TABLE store_subject (
  tenant_id     UUID NOT NULL,
  subject_id    UUID PRIMARY KEY,
  store_id      UUID NOT NULL,
  subject_name  TEXT NOT NULL,
  settlement_subject TEXT,
  valid_during  DATERANGE NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id),
  EXCLUDE USING gist (store_id WITH =, valid_during WITH &&)
);

-- ---------- 权限授权（撤权后立即失效：查询时要求 revoked_at IS NULL） ----------
CREATE TABLE permission_grant (
  grant_id     UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL,
  user_id      UUID NOT NULL REFERENCES app_user(user_id),
  store_id     UUID NOT NULL,
  capability   TEXT NOT NULL,   -- 例：WORK_RECORD_CREATE / WORK_RECORD_VIEW_OWN / WORK_RECORD_CONFIRM ...
  valid_during DATERANGE NOT NULL DEFAULT daterange(CURRENT_DATE, NULL),
  granted_by   UUID REFERENCES app_user(user_id),
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, store_id) REFERENCES store(tenant_id, store_id)
);
CREATE INDEX permission_grant_lookup ON permission_grant (tenant_id, user_id, store_id) WHERE revoked_at IS NULL;

-- ---------- 登录会话 / 刷新令牌（G7-AUTH-001 提案） ----------
-- 仅存 refresh token 的哈希；轮换：使用后旧 token 置 revoked，family_id 用于检测重放并整族吊销。
CREATE TABLE auth_session (
  session_id         UUID PRIMARY KEY,
  user_id            UUID NOT NULL REFERENCES app_user(user_id),
  family_id          UUID NOT NULL,
  refresh_token_hash BYTEA NOT NULL UNIQUE,
  issued_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL,
  revoked_at         TIMESTAMPTZ,
  revoke_reason      TEXT,
  replaced_by        UUID REFERENCES auth_session(session_id),
  user_agent         TEXT
);
CREATE INDEX auth_session_user ON auth_session (user_id) WHERE revoked_at IS NULL;
CREATE INDEX auth_session_family ON auth_session (family_id);

COMMIT;
