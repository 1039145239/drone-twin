# 云翼农飞 · 彭城坝低空物流调度数字孪生系统（Drone-Twin）

基于 **Three.js + Node.js + MySQL 8.0** 构建的山地农业低空物流调度数字孪生平台，面向四川省阆中市彭城坝 `3.65 km²` 示范区，打通 **农户/飞手移动端（H5 + 微信小程序）** 与 **后台四岗协同工作台（A 数据分析 / B 装备作业 / C 调度撮合 / D 平台运营 + 超级管理员 RBAC 权限控制）** 的全链路实时闭环。

---

## 一、核心特性

- **真实地形三维数字孪生**：基于 `z18` 卫星高清影像与 `z15` 高程地形分块构建（`public/tiles2/`），内置卫星拼缝自动色彩统一着色器与 `4×4` 无缝渲染。
- **后台登录与模块级 RBAC 权限**：独立 `admin_user` / `admin_session` 体系，支持 `HttpOnly Cookie + Bearer` 双兼容鉴权、接口级 `401/403` 强拦截、超级管理员多选模块分配、倍速与全量实时数据表超管专属隔离。
- **空域管控与安全飞行引擎**：
  - D 岗支持在三维地图上**手绘任意形状多边形禁飞区**，支持改名、改半径、启停与删除。
  - **自动飞行自动绕飞**：基于可见图最短路径自动规划多航点绕飞，并在禁飞区变更时半空动态重规划；仅起降端点或母巢落入禁飞区时拦截。
  - **手动飞行入侵告警**：B 岗双摇杆手动接管进入禁飞区时触发顶部横幅、操控台红卡、FPV 越界标识与 `NFZ_INTRUSION` 告警。
- **五约束智能撮合与计费结算**：覆盖作业半径、机型载荷、剩余电量、空域档期准入与经济毛利校验；打通 D2 批量核销与 D3 报表 CSV 导出。
- **双端协同（H5 `/miniapp` + 微信小程序 `miniprogram/`）**：独立用户与会话表，严格校验实名与挂账资质后下单、模拟支付、实时距离与 ETA 追踪，并支持飞手自主建档提审。

---

## 二、目录结构

```text
drone-twin/
├── index.html                  # 后台四岗 3D 控制台与登录门户
├── miniapp.html                # 农户/飞手端 H5（/miniapp）
├── debug.html                  # 超管专属实时结构化数据监控表
├── server.js                   # 前端静态资源与 /api/* 反向代理网关（默认 5180）
├── .env                        # 本地数据库与端口环境变量参考
├── AGENTS.md                   # 本地运行规范（禁止默认拉起内网穿透）
├── db/
│   ├── schema_v2.sql           # 核心业务表结构（vertiport/drone/order/task/settlement...）
│   ├── seed_v2.sql             # 彭城坝基准点位、配置与规则数据
│   └── config.sql              # 系统颜色、阈值与展示配置
├── server/
│   ├── index.js                # 后端 HTTP/SSE API 主服务与 RBAC 鉴权路由（默认 5181）
│   ├── sim.js                  # 无人机状态机仿真、五约束撮合、自动绕飞与禁飞区告警引擎
│   ├── admin_auth.js           # 后台账号、scrypt 密码与模块 RBAC 权限管理
│   ├── miniapp_users.js        # 小程序用户、地块与实名认证审核模块
│   ├── miniapp_payments.js     # 小程序支付与退款处理
│   ├── d_service.js            # D 岗总览、批量结算、对账导出与审计日志
│   ├── analytics.js            # A 岗成本模型、经营盈利与设备健康画像
│   ├── dispatch_policy.js      # 预约时段、每周排班与准入校验规则
│   ├── order_fulfillment.js    # 拆单合运与履约状态汇总
│   ├── order_pricing.js        # 订单报价与架次收益分摊
│   ├── order_reporting.js      # 财务报表口径计算
│   ├── db.js                   # MySQL 8 连接池与事务封装
│   ├── test-db.js              # 数据库连通性自检脚本
│   └── package.json            # 后端依赖清单（mysql2 ^3.26.0）
├── src/
│   ├── main.js                 # Three.js 场景入口、登录引导、手绘禁飞区与 3D 绕飞渲染
│   ├── streamBus.js            # 跨标签页 BroadcastChannel + EventSource 实时流客户端
│   ├── geo/                    # 地形分块、拼缝色彩统一、高程剖面与屋顶识别
│   ├── scene/                  # 3D 机队、航网、村标、建筑、植被与大棚渲染
│   └── ui/                     # 四岗控制台与鉴权（authAdmin.js/panels.js/roleA.js/roleD.js/farmerAudit.js）
├── miniprogram/                # 微信小程序原生工程（可直接导入微信开发者工具）
├── public/                     # 三维模型（.glb）、Three.js 与本地离线瓦片（tiles/、tiles2/）
└── docs/
    └── 系统标准操作规程-SOP.md # 平台各岗位标准操作规程（SOP）
```

---

## 三、环境准备与依赖清单

| 组件 | 推荐版本 | 说明 |
|---|---|---|
| **操作系统** | Windows 10/11 或 Linux (Ubuntu 22.04+) | 前端浏览器需支持 WebGL2 |
| **Node.js** | `v20+` / 推荐 `v24.9.0` | 后端仅依赖 `mysql2`；前端原生 ES Modules，**无需构建打包** |
| **MySQL** | `8.0.28+` | 需启用 `JSON` 字段与 `utf8mb4` 字符集 |
| **浏览器** | Chrome / Edge 最新版 | 推荐分辨率 `≥ 1366×768` |

---

## 四、详细部署步骤

### 步骤 1：准备数据库（MySQL 8.0）

1. **启动 MySQL 服务**（默认端口 `3306`），使用 `root` 登录数据库并创建库与业务账号：

```sql
CREATE DATABASE IF NOT EXISTS drone_twin DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER IF NOT EXISTS 'drone'@'127.0.0.1' IDENTIFIED WITH mysql_native_password BY 'drone123';
CREATE USER IF NOT EXISTS 'drone'@'localhost' IDENTIFIED WITH mysql_native_password BY 'drone123';
GRANT ALL PRIVILEGES ON drone_twin.* TO 'drone'@'127.0.0.1';
GRANT ALL PRIVILEGES ON drone_twin.* TO 'drone'@'localhost';
FLUSH PRIVILEGES;
```

> 注：[server/db.js](file:///c:/npm/drone-twin/server/db.js) 已配置 `allowPublicKeyRetrieval: true`，兼容 MySQL 8 默认的 `caching_sha2_password` 插件。

2. **导入基线表结构与初始点位数据**（在项目根目录执行）：

```bash
mysql -h 127.0.0.1 -P 3306 -u drone -pdrone123 drone_twin < db/schema_v2.sql
mysql -h 127.0.0.1 -P 3306 -u drone -pdrone123 drone_twin < db/seed_v2.sql
mysql -h 127.0.0.1 -P 3306 -u drone -pdrone123 drone_twin < db/config.sql
```

> 说明：其余扩展表（`admin_user`、`admin_session`、`miniapp_user`、`farmer_plot`、`miniapp_session`、`miniapp_payment`、`miniapp_refund`、`audit_log`、`drone_profile`）会在首次启动 `server/index.js` 时自动 `CREATE TABLE IF NOT EXISTS` 并写入演示账号及 12 架完整无人机档案。

---

### 步骤 2：配置环境变量与安装后端依赖

1. **安装后端依赖**（仅 `server/` 目录需要安装 `mysql2`）：

```bash
cd server
npm install --omit=dev
```

2. **检查环境变量**（参考根目录 `.env`；Node 启动时可通过系统环境变量覆盖）：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `DB_HOST` | `127.0.0.1` | MySQL 主机地址 |
| `DB_PORT` | `3306` | MySQL 端口 |
| `DB_USER` | `drone` | MySQL 用户名 |
| `DB_PASSWORD` | `drone123` | MySQL 密码 |
| `DB_NAME` | `drone_twin` | 数据库名称 |
| `API_PORT` | `5181` | 后端 API 与 SSE 实时流监听端口 |
| `PORT` / `WEB_PORT` | `5180` | 前端静态网关（`server.js`）监听端口 |

3. **验证数据库连通性**：

```bash
node server/test-db.js
```

看到 `✅ Node 已经能读写 MySQL 了` 即表示数据库就绪。

---

### 步骤 3：启动本地前后端服务

> 请遵守 [AGENTS.md](file:///c:/npm/drone-twin/AGENTS.md) 规范：日常部署仅启动本地 MySQL（`3306`）、后端（`5181`）与前端（`5180`），**不要默认启动内网穿透或公网隧道**。

#### 方式 A：命令行分别启动（通用 Windows / Linux）

1. **启动后端调度与接口服务（端口 `5181`）**：
```powershell
# Windows PowerShell 示例
Set-Location c:\npm\drone-twin\server
C:\npm\tools\node-v24.9.0-win-x64\node.exe index.js
```
启动成功标志：
```text
[api] MySQL 8.0.28 已连接
[sim] 载入 10 个起降点 / 12 架无人机
[api] http://127.0.0.1:5181
[api] 实时流 http://127.0.0.1:5181/api/stream
```

2. **启动前端静态与反向代理网关（端口 `5180`）**：
```powershell
Set-Location c:\npm\drone-twin
C:\npm\tools\node-v24.9.0-win-x64\node.exe server.js
```
启动成功标志：
```text
[drone-twin] running at http://127.0.0.1:5180
```

#### 方式 B：Windows 一键脚本（需核对脚本盘符路径）
- 仓库提供 [启动数据库.bat](file:///c:/npm/drone-twin/启动数据库.bat)、[启动大屏.bat](file:///c:/npm/drone-twin/启动大屏.bat) 与 [scripts/start-all.ps1](file:///c:/npm/drone-twin/scripts/start-all.ps1)。
- **注意**：使用前请先检查 `scripts/start-all.ps1` 中的 `$Root`、`$Node`、`$Mysqld`、`my.ini` 路径是否与当前部署盘符（如 `C:\npm\` vs `D:\DSH\`）一致。

#### 方式 C：生产环境进程守护与 Nginx 反向代理（Linux 推荐）

1. **使用 PM2 托管进程**：
```bash
pm2 start server/index.js --name drone-api --cwd /opt/drone-twin/server
pm2 start server.js --name drone-web --cwd /opt/drone-twin
pm2 save
```

2. **Nginx 反向代理配置示例**（如需 HTTPS 域名对外提供服务）：
> 注意：`/api/stream` 与 `/api/miniapp/stream` 为 Server-Sent Events（SSE）长连接，必须关闭 `proxy_buffering`，并保证前端与 `/api` 同域以携带 `HttpOnly` 登录 Cookie。

```nginx
server {
    listen 80;
    server_name your-domain.example.com;

    # 前端静态文件与默认入口
    location / {
        proxy_pass http://127.0.0.1:5180;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }

    # SSE 实时遥测流直连后端，关闭缓冲
    location ~ ^/api/(miniapp/)?stream$ {
        proxy_pass http://127.0.0.1:5181;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    # 其他业务 API 转发后端
    location /api/ {
        proxy_pass http://127.0.0.1:5181;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

---

### 步骤 4：微信小程序前端部署（可选）

1. 使用微信开发者工具导入 [miniprogram/](file:///c:/npm/drone-twin/miniprogram/project.config.json) 目录。
2. 在 [miniprogram/app.js](file:///c:/npm/drone-twin/miniprogram/app.js) 与 [miniprogram/utils/api.js](file:///c:/npm/drone-twin/miniprogram/utils/api.js) 中核对接口地址 `apiBase`：
   - 本地开发联调：`http://127.0.0.1:5181/api`（需在开发者工具「详情 → 本地设置」勾选 *不校验合法域名*）。
   - 线上真机预览：配置为已备案 HTTPS 域名 `https://your-domain.example.com/api`，并在微信小程序后台配置 `request` 合法域名。

---

## 五、部署验收与初始账号

### 5.1 接口与页面验收清单
1. **健康检查**：`GET http://127.0.0.1:5181/api/health` 返回 `{"ok":true,...}`。
2. **未登录拦截验证**：
   - 未登录访问 `GET http://127.0.0.1:5180/api/snapshot` 应返回 `401`。
   - 打开 `http://127.0.0.1:5180/` 应首先看到独立登录页 `#auth-gate`，不会泄露后台业务面板与实时数据。
3. **登录与权限验证**：使用超管账号登录后，应可见 `A/C/B/D` 全部 Tab、顶部 `1x/2x/3x` 倍速条、右下角 `实时数据` 抽屉及右上角 `⚙ 权限管理`。
4. **H5 小程序验证**：打开 `http://127.0.0.1:5180/miniapp`，首页站点与演示账号列表正常展示。

### 5.2 预置账号速查（生产上线前请务必修改密码）

**后台管理演示账号**（登录门户自带快捷填充）：

| 账号 | 初始密码 | 权限范围 |
|---|---|---|
| `admin` | `admin123` | 超级管理员（全模块 + 倍速 + 实时数据 + 权限分配） |
| `role_a` | `demo123` | 仅 A 岗（数据分析与准入审核） |
| `role_b` | `demo123` | 仅 B 岗（装备接单与摇杆驾驶） |
| `role_c` | `demo123` | 仅 C 岗（调度撮合与熔断控制） |
| `role_d` | `demo123` | 仅 D 岗（总控结算、实名审核与地图手绘禁飞区） |

**小程序演示账号**：

| 手机号 | 名称 | 状态 |
|---|---|---|
| `18000006521` | 张大伯 | 已实名（可下单、挂账） |
| `13800001122` | 李大姐 | 未实名（用于演示实名提交与审核拦截） |
| `13900006688` | 王飞手 | 已实名（农户/飞手双栖） |

---

## 六、常用运维命令与故障排查

### 6.1 运维操作
- **查看前端/后端 JS 语法**：
  ```powershell
  node --check server/index.js
  node --check server/sim.js
  node --check src/main.js
  ```
- **日志与健康状态**：
  - 后端定时自动清理 3 天前的 `telemetry_1s` 历史遥测（每小时执行一次）。
  - 导出每日运营/结算对账单：D 岗 `③ D3 日报与对账` 内直接下载 UTF-8 BOM CSV。

### 6.2 常见问题
- **页面提示 `API 未启动（127.0.0.1:5181）`**：检查 `server/index.js` 是否已启动以及 MySQL `3306` 是否在线。
- **跨端口访问时 Cookie 登录失效**：请通过同域地址访问（`http://127.0.0.1:5180/` 不要混用 `localhost:5180` 与 `127.0.0.1:5181`），Cookie 按主机名绑定。
- **三维底图未显示**：检查 `public/tiles2/`、`public/vendor/three/` 是否完整存在，并确认使用支持 WebGL2 的浏览器访问。
- **详细业务与岗位操作**：请参阅 [docs/系统标准操作规程-SOP.md](file:///c:/npm/drone-twin/docs/系统标准操作规程-SOP.md)。
