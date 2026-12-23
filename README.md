# 翼联新农 · 彭城坝低空物流调度数字孪生系统（Drone-Twin）

基于 **React 19 + TypeScript + Vite + Three.js + Node.js + MySQL 8.0** 构建的山地农业低空物流调度数字孪生平台（当前版本 `v1.0.0`），面向四川省阆中市彭城坝 `3.65 km²` 示范区，打通 **农户/飞手移动端（H5 + 微信小程序）** 与 **后台四岗协同工作台（A 数据分析 / B 平台运营 / C 调度撮合 / D 装备作业 + 超级管理员 RBAC 权限控制）** 的全链路实时闭环。

快速上手请看 [v1.0.0 使用说明](v1.0.0-使用说明.txt) 和 [C 岗调度手册](docs/C岗调度内核终端操作手册.md)。

**首次接单**　每次服务启动后，C 岗在「调度派单」中点击「开通通道」，在终端执行 `pool open`。看到「订单池已通」后即可接收新订单。合规核验通过后，再按一次回车开始五约束撮合。

**演练**　气象突变后，由 C 岗下发工单，D 岗规划陆运路线，再同步时效至客户端。按 `Alt + 3` 可打开 B 岗智能体置入演示窗口。页面仅展示链接，不会访问该地址。

---

## 一、核心特性

- **真实地形三维数字孪生**：基于 `z18` 卫星高清影像与 `z15` 高程地形分块构建（`public/tiles2/`），内置卫星拼缝自动色彩统一着色器与 `4×4` 无缝渲染。
- **后台登录与模块级 RBAC 权限**：独立 `admin_user` / `admin_session` 体系，支持 `HttpOnly Cookie + Bearer` 双兼容鉴权、接口级 `401/403` 强拦截、超级管理员多选模块分配、C 岗与超管可切换倍速，全量实时数据表仅超管可用。
- **A 岗动态机型成本与经营分析**：
  - 新增专用 MySQL 机型基础成本表 `drone_model_cost`（`0005_drone_model_cost.sql`），分机型维护折旧年限、购机价、电池/保险/运维等 7 项核心参数，严格 `0` 架次起步并按 `年固定成本 / (本年架次 + 1) + 单次电池损耗` 实时喂给 C 岗五约束毛利核算。
  - Tab ④ 升级为单屏无滚动 2×2 毛玻璃经营看板，支持弹窗编辑机型参数、单机规模摊薄/年盈利爬坡曲线与「农户单机基准」对照；订单送达后村域 / 站点月度下钻自动刷新。
- **空域管控与 D 岗全机队作业控制**：
  - D 岗支持在三维地图上**手绘任意形状多边形禁飞区**，支持改名、改半径、启停、删除及 **MySQL `zone` 表持久化**；自动飞行支持可见图自动绕飞与半空动态重规划。
  - **D 岗全局控制面板**：未选中单机时右侧呈现「全机队控制」面板，支持**低电量自动返航充电开关与 20%/30%/40% 阈值**、**完单自动归巢开关**、**节能（9 m/s）/ 标准（11 m/s）/ 疾速（15 m/s）三档巡航限速**，以及**全员悬停/恢复、全员返航、低电充电、故障复位**一键群控。
  - **D 岗手动驾驶闭环**：双摇杆与键盘速度实时跟随全机队限速档与全局 `1x/2x/3x` 倍速，接管配送任务显示绿色固定指引航线，闯入禁飞区触发三级越界告警，送达后自动装卸回单。
- **单端口同源架构与高低频 SSE 分离**：统一由 `server/index.js`（默认 `5180`）同源提供静态产物、REST API 与 SSE 实时流；`streamBus.js` 自动合成高频遥测帧与低频状态变更帧，兼顾 3D 流畅度与 React 面板渲染性能。
- **五约束智能撮合与 C 岗常态调度台**：覆盖作业半径、机型载荷、剩余电量、空域档期准入与动态毛利校验；老年机（>180 循环）在运力池清晰展示橙色降权徽标；C 岗单机详情卡独立悬浮于常态三页签调度台左侧不挤压订单池；前四项全绿且仅毛利不足时支持自定义毛玻璃弹窗二次确认**经营特批派单**。
- **3D 视觉与全站 UI 精修**：起降点升级为贴地全息雷达停机坪与渐变光柱、机身状态环与贴地选机瞄准环按距离淡化、经纬度改为航天 HUD 双胶囊；全站桌面端与 H5 小程序消灭浏览器原生 `alert/confirm/prompt`，统一为带弹性入退场动画的毛玻璃弹窗；首帧 WebGL 着色器预热配合高空相机俯冲与 HUD 阶梯入场过渡。
- **双端协同（H5 `/miniapp` + 微信小程序 `miniprogram/`）**：独立用户与会话表，严格校验实名与挂账资质后下单、模拟支付、实时距离与 ETA 追踪，并支持飞手自主建档提审。

---

## 二、目录结构

```text
drone-twin/
├── index.html                  # 后台四岗 3D 控制台与登录门户入口（Vite 多页入口）
├── miniapp.html                # 农户/飞手端 H5（/miniapp，Vite 多页入口）
├── debug.html                  # 超管专属实时结构化数据监控表（Vite 多页入口）
├── package.json                # 根目录工程脚本（dev/build/start/test/typecheck/check）
├── vite.config.mjs             # Vite 8 多页构建与 React 插件配置（输出至 dist/）
├── tsconfig.json               # TypeScript 严格模式配置（允许与 Three.js JS 混合编译）
├── server.js                   # 兼容入口（转发至 server/index.js 单端口 5180 服务）
├── .env                        # 本地数据库与端口环境变量参考
├── AGENTS.md                   # 本地运行规范（禁止默认拉起内网穿透）
├── shared/
│   ├── pricing.mjs             # 前后端与小程序共用统一定价与分账规则
│   └── nofly_path.mjs          # 自动飞行与 D 岗规划指引共用的空域绕行算法
├── db/
│   ├── migrations/             # 生产与测试共用的版本化 SQL 迁移
│   ├── schema_v2.sql           # 历史演示重建脚本
│   ├── seed_v2.sql             # 彭城坝基准点位、12 架无人机、演示账号与规则数据
│   └── config.sql              # 系统颜色、阈值与展示配置
├── server/
│   ├── index.js                # 单端口 HTTP/SSE API 与静态/dist 统一服务入口（默认 5180）
│   ├── middleware/             # 鉴权守卫（auth.js）与 HTTP 工具（http_utils.js）
│   ├── routes/                 # 分域路由（auth / sim_ops / orders / miniapp / stream）
│   ├── sim.js                  # 仿真门面导出层（聚合 server/sim/ 五个内聚模块）
│   ├── sim/                    # state / pathfinding / dispatch_engine / physics_loop / persistence
│   ├── admin_auth.js           # 后台账号、scrypt 密码与模块 RBAC 权限管理
│   ├── miniapp_users.js        # 小程序用户、地块与实名认证审核模块
│   ├── miniapp_payments.js     # 小程序支付与退款处理
│   ├── d_service.js            # B 岗总览、批量结算、对账导出与审计日志
│   ├── analytics.js            # A 岗成本模型、经营盈利与设备健康画像
│   ├── model_costs.js          # 按机型基础成本表（drone_model_cost）加载与动态成本计算
│   ├── dispatch_policy.js      # 预约时段、每周排班与准入校验规则
│   ├── order_fulfillment.js    # 拆单合运与履约状态汇总
│   ├── order_pricing.js        # 订单报价与架次收益分摊（对齐 shared/pricing.mjs）
│   ├── order_reporting.js      # 财务报表口径计算
│   ├── db.js                   # MySQL 8 连接池与事务封装
│   ├── test-db.js              # 数据库连通性自检脚本
│   └── package.json            # 后端依赖清单（mysql2、Pino）
├── src/
│   ├── main.js                 # Three.js 场景入口、React 挂载引导与 3D 航线/无人机联动
│   ├── streamBus.js            # 高低频 SSE 客户端与 Snapshot 合成总线
│   ├── react/                  # 3D 桌面控制台 React 19 + TS 组件层
│   │   ├── App.tsx             # 根应用与多区域 Portal 分发
│   │   ├── mountReact.tsx      # Three.js 与 React 间 CustomEvent 桥接挂载
│   │   ├── api/adminApi.ts     # 后台强类型 API 客户端
│   │   ├── store/twinStore.ts  # 单一订阅状态仓（useSyncExternalStore）
│   │   └── components/         # AuthGate、弹窗、RoleA/B/C/D 控制台及 SVG 图表组件
│   ├── types/                  # TypeScript 契约类型定义（twin.ts、legacyModules.d.ts）
│   ├── styles/                 # 桌面控制台与 /miniapp 抽离样式（tokens/layout/panels/modals/miniapp）
│   ├── miniapp/                # H5 小程序模块化脚本（auth/main/orders/pilot/state/trackMap）
│   ├── geo/                    # 地形分块、拼缝色彩统一、高程剖面与屋顶识别
│   ├── scene/                  # 3D 机队、航网、村标、建筑、植被与大棚渲染
│   └── ui/                     # 3D 控制器与桥接层（cameraController/nfzController/panels/authAdmin）
├── tests/                      # Node 原生 node:test 自动化回归测试（88 用例）
├── scripts/                    # 一键启动与更新检查脚本（start-all.ps1 / update.ps1）
├── miniprogram/                # 微信小程序原生工程（可直接导入微信开发者工具）
├── public/                     # 三维模型（.glb）、Three.js 与本地离线瓦片（tiles/、tiles2/）
└── docs/
    ├── 系统标准操作规程-SOP.md # 平台各岗位标准操作规程（SOP）
    └── 架构重构实施文档.md     # 重构路线图与当前完成状态记录
```

---

## 三、环境准备与依赖清单

| 组件 | 推荐版本 | 说明 |
|---|---|---|
| **操作系统** | Windows 10/11 或 Linux (Ubuntu 22.04+) | 前端浏览器需支持 WebGL2 |
| **Node.js** | `v20+` / 推荐 `v24.9.0` | 支持原生 `node:test` 与 `--check` |
| **前端工程** | Vite 8 + React 19 + TypeScript | 桌面端控制台通过 `npm run build` 打包至 `dist/` |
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

> 注：[server/db.js](server/db.js) 已配置 `allowPublicKeyRetrieval: true`，兼容 MySQL 8 默认的 `caching_sha2_password` 插件。

2. **初始化或升级数据库**。先安装服务端依赖并设置 `.env` 或 `DB_*` 环境变量，再执行：

```bash
npm ci --prefix server
npm run db:migrate
```

首次创建演示库时，用 `node scripts/init-test-db.js` 代替 `npm run db:migrate`，一次执行迁移并装载彭城坝点位、机队和配置。脚本仅接受空库。`db/schema_v2.sql` 和 `db/seed_v2.sql` 是含重置语句的历史演示脚本。

应用监听端口前也会执行迁移。迁移按 `db/migrations/` 文件编号执行，`schema_migration` 记录版本和 SHA-256 校验和。升级已有 v2 库时先备份，再执行迁移。新增迁移使用下一个编号，已应用的文件保持原样。每个 `-- migrate:step` 下写一条 SQL，DDL 必须支持从已完成的步骤继续，因为 MySQL DDL 会隐式提交。

---

### 步骤 2：安装依赖、构建前端与检查配置

1. **安装根目录前端构建依赖与后端依赖**：

```bash
# 根目录：安装 Vite / React / TypeScript 并生成 dist/ 生产包
npm install
npm run build

# 服务端依赖
cd server && npm install --omit=dev
```

2. **检查环境变量**（参考根目录 `.env`，系统环境变量优先）。Fastify 服务启动前用 Zod 校验配置，失败时只报告变量名。

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `DB_HOST` | `127.0.0.1` | MySQL 主机地址 |
| `DB_PORT` | `3306` | MySQL 端口 |
| `DB_USER` | `drone` | MySQL 用户名 |
| `DB_PASSWORD` | `drone123` | MySQL 密码 |
| `DB_NAME` | `drone_twin` | 数据库名称 |
| `PORT` / `WEB_PORT` | `5180` | **统一同源单端口服务**（`server/index.js` 同时承载 `dist/` 静态资源、REST API 与 SSE） |
| `API_PORT` | `5180` | 历史兼容环境变量（未显式分离时与 `PORT` 同端口） |
| `LOG_LEVEL` | `info` | Pino JSON 日志级别 |
| `REDIS_ENABLED` | `false` | 设置为 `true` 时启动 Redis 客户端 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | 客户端连接地址，支持 `redis://` 和 `rediss://` |
| `CORS_ALLOWED_ORIGINS` | 空 | 允许跨域访问的完整 Origin，以逗号分隔。同源访问无需配置 |
| `COOKIE_SECURE` / `TRUST_PROXY` | `false` | 显式要求 Secure Cookie，或从可信同机代理识别 HTTPS |
| `SEED_ADMIN_ACCOUNTS` / `DEMO_MINIAPP_ENABLED` | 开发时启用 | 设置 `false` 关闭相应演示功能，生产环境强制关闭 |

网关校验 GET 查询、路径参数及 POST JSON 请求体。校验失败返回 HTTP `400`、`code: "VALIDATION_ERROR"`、首个错误 `field` 和 `issues` 列表。请求体仍以 1 MiB 为上限。静态资源和支持的 REST 响应可协商压缩，两条 SSE 保持实时发送。

3. **验证数据库连通性**：

```bash
node server/test-db.js
```

看到 `✅ Node 已经能读写 MySQL 了` 即表示数据库就绪。

---

### 步骤 3：启动本地前后端服务

> 请遵守 [AGENTS.md](AGENTS.md) 规范：日常部署仅启动本地 MySQL（`3306`）与单端口统一服务（`5180`），**不要默认启动内网穿透或公网隧道**。

#### 方式 A：命令行启动（通用 Windows / Linux）

1. **生产 / 演示单端口启动（默认监听 `5180`）**：
```powershell
# 在项目根目录执行
npm start
# 或直接运行 node server/index.js
```
启动成功后，Pino JSON 日志的 msg 字段依次出现以下内容。
```text
MySQL connected
simulation loaded
drone-twin ready
```

2. **前端 React/TS 开发调试（可选，热更新）**：
```powershell
# 先启动 npm start 占住 5180 后端，再启动 Vite dev server（自动代理 /api 到 5180）
npm run dev
```

#### 方式 B：Windows 一键脚本

**局域网访问**

双击 `启动大屏.bat` 后，正常启动和临时演示都会显示局域网地址。其他电脑连接同一可信网络，在浏览器输入启动窗口显示的完整地址，例如 `http://192.168.1.20:5180/`。多张网卡时请选择与客户端同网段的地址。切换网络后重启脚本。网页、API 和实时推送共用该端口，数据库无需对外开放。

- 仅限同一 IPv4 子网的私有地址。使用 HTTP 时请在可信网络中操作，先修改演示账号默认密码。访客 Wi-Fi 或开启客户端隔离的网络可能禁止互访。
- 只需本机使用时运行 `.\启动大屏.bat -LocalOnly`。手动运行 `npm.cmd start` 默认也仅限本机，使用 `npm.cmd start -- --lan` 启用局域网访问。
- 如果其他电脑无法连接，请检查 Windows 防火墙。可在部署电脑的管理员 PowerShell 中执行下列命令，仅允许专用或域网络中本地子网访问大屏端口。若修改过端口，请替换 5180。请先确认网络可信，公用网络配置不会匹配这条规则。

```powershell
New-NetFirewallRule -DisplayName "Drone Twin LAN 5180" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5180 -RemoteAddress LocalSubnet -Profile Private,Domain
```

**首次启动与运行环境**
- 当前源码中的 [启动大屏.bat](启动大屏.bat) 可直接双击。首次运行需要联网。脚本查找可用的 Node.js 和 MySQL，缺少便携环境时从国内镜像下载，显示进度和速度，并校验 SHA-256。Node.js 使用 npmmirror 和华为云，MySQL 使用华为云，npm 安装优先使用 npmmirror，失败后切换华为云。不会修改全局 npm 配置。也可把原版 `mysql-8.0.28-winx64.zip`、`node-v24.23.0-win-x64.zip` 放到项目的 `tools` 文件夹，启动时会优先校验并解压。源码缺少 `dist/` 时会自动构建前端。
- 本机需要补装 MySQL 所依赖的 Microsoft Visual C++ x64 运行库时，脚本会使用部署包内的 `tools/VC_redist.x64.exe`，校验微软签名后再打开 Windows 授权窗口。源码用户需自行准备该安装文件或预装运行库。
- 如果创建新的项目本地 MySQL，脚本将运行环境、数据库和日志保存在 `.runtime/`。项目缺少 `.env` 时会生成带随机数据库密码的本地配置。演示模式会为新建库初始化点位、机队和配置。已有数据库使用当前 `.env` 的参数验证连接。
- 启动菜单按回车继续使用原库，选择「临时演示」会在独立本地端口初始化一套演示库。队列、配置和数据库文件只保留到本次窗口关闭，原库可在下一次正常启动时接着使用。若 Windows 断电，下一次启动会尝试清理上次遗留的临时目录。
- 应用通过端口归属、数据库连通性及网页检查后会打开浏览器。保留启动窗口即可继续使用，关闭窗口或按 `Ctrl+C` 会停止本次启动的服务。此前已在运行的数据库保持运行。失败时查看 `.runtime/app.log` 或 `.runtime/mysql*.log`。
- Windows 入口适用于 Windows 10/11 x64 的本地部署。设置 `REDIS_ENABLED=true` 时，请按后文使用已有 Compose 配置启动 Redis。[启动数据库.bat](启动数据库.bat)也可单独启动已准备的本地数据库。

#### 方式 C：生产环境进程守护与 Nginx 反向代理（Linux 推荐）

1. **使用 PM2 托管统一单端口进程**：
```bash
pm2 start server/index.js --name drone-twin --cwd /opt/drone-twin
pm2 save
```

2. **Nginx 反向代理配置示例**（如需 HTTPS 域名对外提供服务）：
> 注意：`/api/stream` 与 `/api/miniapp/stream` 为 Server-Sent Events（SSE）长连接，必须关闭 `proxy_buffering`。当前为单端口同源架构，全部流量统一转发至 `127.0.0.1:5180` 即可。

```nginx
server {
    listen 80;
    server_name your-domain.example.com;

    # SSE 实时遥测流，关闭缓冲
    location ~ ^/api/(miniapp/)?stream$ {
        proxy_pass http://127.0.0.1:5180;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    # 静态产物（dist/）与全部业务 API 同源转发
    location / {
        proxy_pass http://127.0.0.1:5180;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

---

### 步骤 4：微信小程序前端部署（可选）

1. 使用微信开发者工具导入 [miniprogram/](miniprogram/) 目录。
2. 在 [miniprogram/app.js](miniprogram/app.js) 与 [miniprogram/utils/api.js](miniprogram/utils/api.js) 中核对接口地址 `apiBase`：
   - 本地开发联调：`http://127.0.0.1:5180/api`（需在开发者工具「详情 → 本地设置」勾选 *不校验合法域名*）。
   - 线上真机预览：配置为已备案 HTTPS 域名 `https://your-domain.example.com/api`，并在微信小程序后台配置 `request` 合法域名。

---

## 五、部署验收与初始账号

### 5.1 接口与页面验收清单
1. **健康检查**：`GET http://127.0.0.1:5180/api/health` 返回 `{"ok":true,...}`。
2. **未登录拦截验证**：
   - 未登录访问 `GET http://127.0.0.1:5180/api/snapshot` 应返回 `401`。
   - 打开 `http://127.0.0.1:5180/` 应首先看到独立登录页 `#auth-gate`，不会泄露后台业务面板与实时数据。
3. **登录与权限验证**：使用超管账号登录后，应可见 `A/C/B/D` 全部 Tab、顶部 `1x/2x/3x` 倍速条、右下角 `实时数据` 抽屉及右上角 `⚙ 权限管理`。
4. **H5 小程序验证**：打开 `http://127.0.0.1:5180/miniapp`，首页站点与演示账号列表正常展示。

### 5.2 生产管理员初始化与本地演示账号

上线时设置 `NODE_ENV=production`。若库中没有启用的非演示超级管理员，首次启动前通过部署环境注入 `BOOTSTRAP_ADMIN_USERNAME` 与 `BOOTSTRAP_ADMIN_PASSWORD`。用户名使用 3–24 位字母、数字、下划线或短横线，密码至少 16 位。管理员创建成功后从部署配置移除这两个变量。已有的演示用户和历史记录会保留，生产环境会拒绝预置演示用户登录和使用既有会话。

生产环境的两个演示账号接口返回空列表。短信发送、验证码登录和短信重置密码在接入真实短信前停用。小程序密码登录可继续使用。Nginx 在同机终止 HTTPS 时，可以配置 `COOKIE_SECURE=true`，或由 Nginx 覆盖 `X-Forwarded-Proto` 并配置 `TRUST_PROXY=true`。

**后台管理演示账号**（登录门户自带快捷填充）：

| 账号 | 初始密码 | 权限范围 |
|---|---|---|
| `admin` | `admin123` | 超级管理员（全模块 + 倍速 + 实时数据 + 权限分配） |
| `role_a` | `demo123` | 仅 A 岗（数据分析与准入审核） |
| `role_b` | `demo123` | 仅 B 岗（平台运营、结算与实名审核） |
| `role_c` | `demo123` | 仅 C 岗（调度撮合与熔断控制） |
| `role_d` | `demo123` | 仅 D 岗（装备接单、摇杆驾驶与地图手绘禁飞区） |

**小程序演示账号**：

| 手机号 | 名称 | 状态 |
|---|---|---|
| `18000006521` | 张大伯 | 已实名（可下单、挂账） |
| `13800001122` | 李大姐 | 未实名（用于演示实名提交与审核拦截） |
| `13900006688` | 王飞手 | 已实名（农户/飞手双栖） |

---

## 六、常用运维命令与故障排查

### 6.1 运维与验证命令
- **全仓语法 + TypeScript 类型检查 / 构建 / 回归测试**：
  ```powershell
  npm run check   # JS 语法检查 + tsc --noEmit
  npm run build   # Vite 生产构建到 dist/
  npm test        # 自动化回归测试
  ```
- **日志与健康状态**：
  - API 响应包含 X-Request-Id，可用于关联访问日志和脱敏的 5xx 错误。请求体上限为 1 MiB，超限返回 413。
  - 后端定时自动清理 3 天前的 `telemetry_1s` 历史遥测（每小时执行一次）。
  - 导出每日运营/结算对账单：B 岗 `③ D3 日报与对账` 内直接下载 UTF-8 BOM CSV。

#### 启用本地 Redis

```powershell
docker compose -f compose.redis.yml up -d --wait
```

Compose 将 Redis 发布到 `127.0.0.1:6379`，用于本地开发。将 `.env` 中的 `REDIS_ENABLED` 设为 `true` 后重启应用，连接成功时服务日志会记录 `Redis ready`。设置 `REDIS_ENABLED=false` 时，应用跳过 Redis 连接，可直接在 MySQL 环境中运行。

后台登录、小程序登录和短信重置密码分别限流。每个 15 分钟计数窗口内，单个账号或手机号最多失败 5 次，单个来源 IP 在同一接口最多失败 30 次。验证码有效期为 5 分钟，验证成功后立即消费。每个手机号最短 60 秒可重发，且每小时最多发送 5 次。每个来源 IP 在 10 分钟内最多发送 12 次。达到上限时返回 `429` 和 `Retry-After`。

显式关闭 Redis 时，验证码和限流由当前进程内存处理。启用 Redis 后若连接不可用，受保护的认证写入接口返回 `503`。生产环境继续关闭模拟短信。部署在同机 Nginx 后时，可在代理覆盖 `X-Real-IP` 的条件下设置 `TRUST_PROXY=true`，按可信来源 IP 限流。

A 岗分析、D1 总览和 D3 对账在鉴权后使用最长 5 秒的 Redis 缓存。缓存键包含 A 岗敏感性参数和各报表的业务日期。下单、派单、结算和改参成功后，相关报表缓存统一失效。Redis 关闭或暂不可用时，报表直接查询 MySQL。连接恢复后的首次读取会先补做未完成的失效。

后台和小程序的 Session 优先从 Redis 读取，缓存未命中、Redis 关闭或故障时查询原 MySQL 会话表。Redis 使用令牌摘要作为键，缓存租期至多一秒，且受原会话到期时间限制。改密、禁用后台账号或变更后台权限后，该账号需要重新登录。普通登出撤销当前会话，并刷新该账号的全部会话缓存。两条 SSE 每秒批量复核有效会话，在吊销后关闭相应连接。

```powershell
docker compose -f compose.redis.yml stop redis
```

#### 使用空库复现 CI

GitHub Actions 每次运行启动独立的 MySQL 8.0.28，迁移并初始化空库后启动 `127.0.0.1:5180`，健康检查通过后运行测试。另一个作业会从空卷启动完整 Compose 栈并检查 Nginx 入口和生产演示门禁。

本地复现时，先用 MySQL 管理账号创建新的空测试库，并给测试用户授予该库的权限。在运行初始化、启动服务和测试的终端中使用同一组 `DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`。设置 `NODE_ENV=test`、`SEED_ADMIN_ACCOUNTS=true` 和 `DEMO_MINIAPP_ENABLED=true`，让现有登录测试使用演示账号。初始化脚本拒绝含表或视图的库，每次重新初始化都使用新的空库。

```powershell
npm.cmd ci
npm.cmd ci --prefix server
npm.cmd run check
npm.cmd run build
node scripts/init-test-db.js
node server/index.js
```

服务启动后，在另一个带有相同数据库配置的终端设置 `API_BASE_URL` 并运行 `npm.cmd test`。若隔离服务改用端口 `5181`，启动端设置 `PORT=5181`，测试端设置 `API_BASE_URL=http://127.0.0.1:5181`。

#### 使用 1.0.0 部署压缩包

从 [GitHub 下载 1.0.0 部署包](https://github.com/1039145239/drone-twin/releases/download/v1.0.0/drone-twin-v1.0.0-cn-deploy.zip)，解压到独立目录。包内包含源码、锁文件、数据库迁移、离线资源和生产构建 `dist/`。

在 Windows 10/11 x64 上双击 `启动大屏.bat`。首次启动需要联网以准备缺少的运行环境和服务端依赖。按回车正常启动，或选 `2` 进入临时演示。临时演示预置点位、机队、账号和计价规则，订单与结算从空开始，关闭启动窗口后清理当次临时库。

如需手动启动，按 `.env.example` 创建 `.env` 并配置目标数据库，然后在解压后的项目根目录运行以下命令。

```powershell
npm.cmd ci --prefix server
npm.cmd start
Invoke-RestMethod http://127.0.0.1:5180/api/health
```

已有数据库由服务启动时执行版本化迁移。空演示库可先运行 `node scripts/init-test-db.js`。如需重新构建前端，先执行 `npm.cmd ci`，再执行 `npm.cmd run build`。

#### 使用 Docker Compose 部署

在 `.env.compose.local` 中设置 `MYSQL_ROOT_PASSWORD`、`DB_PASSWORD`、`BOOTSTRAP_ADMIN_USERNAME` 和 `BOOTSTRAP_ADMIN_PASSWORD`。生产账号要求见 5.2 节。然后在仓库根目录运行：

```bash
docker compose --env-file .env.compose.local up --build --wait
```

Nginx 默认发布 `127.0.0.1:5180`，可用 `COMPOSE_HTTP_PORT` 更换端口。MySQL 和 Redis 仅在 Compose 网络内可访问，业务数据保存在 `mysql_data` 卷中。生产空库启动后需导入实际起降点、机队及成本配置。若要启动演示栈，使用独立项目和空卷，设置 `COMPOSE_NODE_ENV=development`，首次 `up` 前用 `docker compose --env-file .env.compose.local run --rm --build app node scripts/init-test-db.js` 装载演示数据。

### 6.2 常见问题
- **页面提示 `API 未启动` 或请求失败**：检查统一单端口服务 `server/index.js`（`5180`）及 MySQL `3306` 是否在线。
- **修改 React/TS 代码后页面未变化**：生产服务默认托管 `dist/`，修改前端后请重新运行 `npm run build`（或调试时运行 `npm run dev`）。
- **三维底图未显示**：检查 `public/tiles2/`、`public/vendor/three/` 是否完整存在，并确认使用支持 WebGL2 的浏览器访问。
- **详细业务与岗位操作**：请参阅 [docs/系统标准操作规程-SOP.md](docs/系统标准操作规程-SOP.md) 与 [docs/架构重构实施文档.md](docs/架构重构实施文档.md)。
