# 钣喷通「微信云托管」5 步极速上线体验版指南（免域名 / 免备案 / 零命令行）

> 适用场景：**不买云服务器、不等域名备案、不敲 Linux 命令**，当天即可让门店老板、业务员与漆工用真实手机扫码体验全功能（含真实微信登录、拍照上传、审批、月度清单、4S 结算与 G6 对账快照）。

---

## 第 1 步：在腾讯云准备 2 样配套资源（约 5 分钟）

1. **PostgreSQL 16 数据库**（腾讯云 PostgreSQL，同地域例如“上海”，建库名 `bpt`，记下内网连接串 `postgres://用户名:密码@内网IP:5432/bpt`）。
2. **对象存储 COS 私有桶**（同地域“上海”，访问权限必须选 **私有读写**）：
   - 记下 5 个参数：`S3_ENDPOINT`（如 `https://cos.ap-shanghai.myqcloud.com`）、`S3_REGION`（如 `ap-shanghai`）、`S3_BUCKET`（桶名，含 `-APPID`）、`S3_ACCESS_KEY_ID`（SecretId）、`S3_SECRET_ACCESS_KEY`（SecretKey）。
   - 在微信公众平台 → 开发管理 → 开发设置 → 服务器域名 → **`downloadFile` 合法域名**里，把你的 COS 桶域名（`https://<你的桶名>.cos.ap-shanghai.myqcloud.com`）加进去（用于手机端直接预览高清证据照片）。

---

## 第 2 步：在微信开发者工具开通「微信云托管」并部署后端（约 5 分钟）

1. 在微信开发者工具顶部工具栏点击 **云托管** → 开通环境（新用户通常有体验免费额度），记下 **环境 ID**（如 `prod-xxxxxx`）。
2. 新建服务，服务名填 **`bpt-api`**，监听端口填 **`3000`**。
3. 上传代码部署：选择本仓库根目录，Dockerfile 路径填 **`deploy/Dockerfile`**。
4. 在云托管控制台 → `bpt-api` → **服务设置 → 环境变量**，逐行填入以下变量：

| 变量名 | 填写说明 |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `MOCK_WX_LOGIN` | `false` |
| `AUTO_MIGRATE_ON_BOOT` | `true`（首次启动自动建全部 12 份数据库表与按月分区，无需连终端！） |
| `DATABASE_URL` | 第 1 步的 PostgreSQL 16 连接串 |
| `JWT_SECRET` | 随机 32 位以上字母数字（务必保存） |
| `PII_KEY` | 随机 32 位以上字母数字（**务必妥善备份，上线后永不更改**） |
| `WX_APPID` | 你的微信小程序 AppID |
| `WX_SECRET` | 你的微信小程序 AppSecret |
| `STORAGE_DRIVER` | `s3` |
| `S3_ENDPOINT` | `https://cos.ap-shanghai.myqcloud.com`（按你的地域） |
| `S3_REGION` | `ap-shanghai` |
| `S3_BUCKET` | 你的 COS 私有桶名 |
| `S3_ACCESS_KEY_ID` | 腾讯云 SecretId |
| `S3_SECRET_ACCESS_KEY` | 腾讯云 SecretKey |
| `S3_PATH_STYLE` | `false`（腾讯云 COS 推荐虚主机模式 `false`） |
| `BOOTSTRAP_INVITE_CODE` | 自定义一个 8 位以上一次性老板激活码，例如 `BPT2026BOSS`（仅空库首次激活生效，激活后自动永久失效！） |
| `BOOTSTRAP_TENANT_NAME` | 你的公司/经销商名称，例如 `某某汽车钣喷中心` |
| `BOOTSTRAP_OWNER_NAME` | 老板称呼，例如 `张总` |

5. 点击 **发布部署**，等待状态变为 **运行中**（健康检查 `/healthz` 自动通过）。

---

## 第 3 步：改 3 行小程序配置并上传“体验版”（约 1 分钟）

打开 [miniprogram/app.js](../miniprogram/app.js)，只改这 3 处：
```js
transport: 'cloudrun',        // 原来是 'http'，改为 'cloudrun'
cloudEnvId: 'prod-xxxxxx',    // 填入第 2 步记下的云托管环境 ID
devMock: false,               // 改为 false，开启真实微信登录
```
点击微信开发者工具右上角 **上传** → 填版本号（如 `1.0.0-beta`）→ 到微信公众平台后台将该版本设为 **体验版**。

---

## 第 4 步：老板手机扫码「一键创世激活」（约 1 分钟）

1. 在微信公众平台 → 成员管理 → **体验成员**，把你自己和要参与体验的业务员、漆工微信号加进去。
2. **你（老板）先用手机扫体验版二维码**：
   - 在登录页的「员工邀请码」框输入第 2 步设置的 `BOOTSTRAP_INVITE_CODE`（如 `BPT2026BOSS`）；
   - 点 **微信一键登录** → 系统自动为你建好公司租户、老板账号及 14 项标准汽车部件目录（该激活码同时自动失效）。
3. 进入 **业务 → 门店管理** 新建你的合作 4S 店，进 **合同规则管理** 配好各部件板块数，进 **员工邀请与权限** 生成 8 位邀请码发给漆工和业务员。

---

## 第 5 步：门店员工扫码开干！
- 业务员和漆工扫同一个体验版二维码 → 输入你发给他们的 8 位邀请码 → 点 **微信一键登录** → 当天即可拿真实手机拍照登记施工、查历史、提返工、录 4S 结算、看对账快照！
- 后续体验满意准备正式公开发布时：关闭 `AUTO_MIGRATE_ON_BOOT`（或保留无妨，迁移幂等）、为业务账号切换至 `bpt_app` 最小权限角色、签署 [G8_发布门禁与签核清单_V1.0.md](../docs/governance/G8_发布门禁与签核清单_V1.0.md)，提交微信官方审核即可。
