# 钣喷通生产环境上云部署指南（保姆级）

> 适用架构：Docker Compose（推荐）或 Linux systemd 裸机部署 + 云 PostgreSQL 16 RDS + 私有对象存储（腾讯云 COS / 阿里云 OSS）。

---

## 一、部署前准备清单

1. **云数据库 PostgreSQL 16**（编码 `UTF8`，开通内网访问 + 自动 PITR 备份）。
2. **私有对象存储桶**（腾讯云 COS 或阿里云 OSS，权限设为**私有读写**，准备 `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`）。
   - 腾讯云 COS S3 兼容 Endpoint 示例：`https://cos.ap-shanghai.myqcloud.com`（`S3_PATH_STYLE=false` 或 `true` 按桶配置）。
   - 阿里云 OSS S3 兼容 Endpoint 示例：`https://oss-cn-shanghai.aliyuncs.com`。
3. **微信小程序凭证**：`WX_APPID`、`WX_SECRET`，以及已备案 HTTPS 域名与 SSL 证书（`fullchain.pem` / `privkey.pem`）。
4. **生成高熵密钥**（在 Linux 终端执行两次并分别备份到密码保险箱）：
   ```bash
   openssl rand -hex 32   # 填入 JWT_SECRET
   openssl rand -hex 32   # 填入 PII_KEY（一旦上线严禁修改或丢失！）
   ```

---

## 二、数据库首次初始化（用管理员连接执行一次）

```bash
# 1. 执行全部 001–012 迁移（幂等）
DATABASE_URL="postgres://rds_admin:ADMIN_PWD@rds-host:5432/bpt" node backend/scripts/migrate.js

# 2. 预建未来 6 个月事件与审计分区
DATABASE_URL="postgres://rds_admin:ADMIN_PWD@rds-host:5432/bpt" node backend/scripts/ensure-partitions.js --months=6

# 3. 创建最小权限业务登录账号（应用绝不使用管理员账号，且严禁在生产执行 db:seed！）
psql "postgres://rds_admin:ADMIN_PWD@rds-host:5432/bpt" -c "
  CREATE ROLE bpt_api_user LOGIN PASSWORD '替换为高强度随机密码';
  GRANT bpt_app TO bpt_api_user;
  ALTER ROLE bpt_api_user SET search_path = bpt, public;
"
```

---

## 三、方式 A：Docker Compose 一键部署（推荐）

```bash
# 1. 准备生产环境变量与 HTTPS 证书
cp backend/.env.example deploy/.env.prod
# 编辑 deploy/.env.prod：
#   NODE_ENV=production
#   MOCK_WX_LOGIN=false
#   DATABASE_URL=postgres://bpt_api_user:强密码@rds-host:5432/bpt
#   JWT_SECRET=<64位十六进制>
#   PII_KEY=<64位十六进制>
#   WX_APPID=<小程序AppID>
#   WX_SECRET=<小程序AppSecret>
#   STORAGE_DRIVER=s3
#   S3_ENDPOINT=... / S3_REGION=... / S3_BUCKET=... / S3_ACCESS_KEY_ID=... / S3_SECRET_ACCESS_KEY=...

mkdir -p deploy/certs
# 将 SSL 证书放入 deploy/certs/fullchain.pem 和 deploy/certs/privkey.pem
# 编辑 deploy/nginx/bpt.conf，将 api.example.com 替换为你的正式域名

# 2. 构建并启动 API + Outbox Worker + Nginx HTTPS
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod up -d --build

# 3. 执行 G8 严格门禁验收（全部 PASS 方可对外开放）
docker compose -f deploy/docker-compose.prod.yml exec api node scripts/g8-preflight.js --strict

# 4. 探活验证
curl -sS https://你的正式域名/healthz
# 预期：{"ok":true,"db":true,"storageDriver":"s3"}
```

---

## 四、方式 B：Linux systemd 裸机部署

```bash
# 1. 将仓库部署至 /opt/bpt，仅安装生产依赖
cd /opt/bpt/backend && npm ci --omit=dev

# 2. 安装 systemd 服务与每月 10 日自动建分区定时器
sudo cp deploy/systemd/bpt-*.service deploy/systemd/bpt-partitions.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bpt-api bpt-outbox-worker bpt-partitions.timer
sudo systemctl status bpt-api bpt-outbox-worker
```

---

## 五、微信小程序正式发版

1. 修改 `miniprogram/app.js`：`devMock: false`，`apiBaseUrl: 'https://你的正式域名'`；
2. 微信公众平台后台配置 `request`、`uploadFile`、`downloadFile` 合法域名（含对象存储域名）；
3. 微信开发者工具上传体验版 → 真机扫码验收 → 签署 `docs/governance/G8_发布门禁与签核清单_V1.0.md` → 提交微信审核上线。
