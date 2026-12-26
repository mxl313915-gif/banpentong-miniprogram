-- 013 M16 多老板独立自助开通：平台开发者白名单发放一次性「老板开通码」，新老板凭真实微信创建完全隔离的新租户（0 数据起步）
-- 说明：仅顺延新增，不修改历史 001–012 迁移

BEGIN;
SET search_path = bpt, public;

CREATE TABLE IF NOT EXISTS owner_onboarding_code (
  onboarding_id     UUID PRIMARY KEY,
  onboarding_code   TEXT NOT NULL UNIQUE CHECK (char_length(onboarding_code) BETWEEN 6 AND 20),
  tenant_name       TEXT NOT NULL CHECK (char_length(trim(tenant_name)) BETWEEN 1 AND 80),
  owner_name        TEXT NOT NULL CHECK (char_length(trim(owner_name)) BETWEEN 1 AND 40),
  note              TEXT,
  created_by        UUID NOT NULL REFERENCES app_user(user_id),
  expires_at        TIMESTAMPTZ NOT NULL,
  used_by           UUID REFERENCES app_user(user_id),
  created_tenant_id UUID REFERENCES tenant(tenant_id),
  used_at           TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS owner_onboarding_code_created
  ON owner_onboarding_code (created_at DESC);

GRANT SELECT, INSERT, UPDATE ON owner_onboarding_code TO bpt_app;

COMMIT;
