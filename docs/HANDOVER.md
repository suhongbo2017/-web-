# 交接文档（HANDOVER）

> 项目：门禁数据查询与人员管理 Web 应用（本地仓库 `D:/PI/access-control`，`main` 分支）。  
> 文档核对时间：2026-12-17。本文基于仓库实际代码、现有文档及本机当前部署/只读状态接口核对编写；数据库行数、旧软件状态与控制器状态可能随运行变化，涉及动态状态处均注明核对时间或请以现查为准。  
> 相关文档：[README](../README.md) · [使用说明](USAGE.md) · [HTTP API](HTTP_API.md) · [数据库结构](SCHEMA.md) · [控制器历史残余卡方案](CONTROLLER_STALE_CARDS_PLAN.md)。

## 1. 交接范围与当前基线

- 应用通过 Web 页面（默认 `http://127.0.0.1:8099`）访问 SQL Server 2000 的 `AXData` 数据库：读查询为主，写操作仅限代码白名单接口；数据下发仅经旧门禁软件 `AccessMain` 官方 UDP 接口的三种数据命令。
- 当前本机部署事实（2026-12-17 核对）：
  - Web 服务监听 `127.0.0.1:8099`，由 Windows 计划任务 `AccessControlWeb` 常驻（登录时触发，运行 `E:\Program Files\nodejs\node.exe server.js`，起始目录 `D:\PI\access-control`）。
  - 本机 `config.json` 指定数据库 `127.0.0.1:1688` / `AXData`（SQL Server 2000，TDS 7.1）；连接密码只保存在本机 `config.json`，本文不记录。
  - 旧门禁软件安装路径为 `E:\Program Files\access\智能门禁管理系统`；其 `Config.ini` 的 `[RUNCONFIG] ServerPort=8002`，`AccessMain` 当前监听 `10.10.0.2:8002`。
  - 本机 `config.json` 中 `control.host=10.10.0.2`、`control.configIniPath=E:\Program Files\access\智能门禁管理系统\Config.ini`，未显式设置 `control.port`，因此端口来自 `Config.ini` 的 `8002`，应答端口为 `8001`。调用只读 `GET /api/download/status` 观察到 `enabled:true`、`port.source=config.ini`、控制器 `R(8)`/`L(9)`、账号 `admin(UserID=1)`。
  - `TEmployee` 既有基线约 893 行（其中含空白软删测试行；具体见 `SCHEMA.md` §5.1 与 `CONTROLLER_STALE_CARDS_PLAN.md`），R/L 控制器内存在更多历史残余卡。
- **硬性边界**：不修改旧软件目录下任何文件/配置，不重启旧软件，不直接连接控制器 IP；不发送任何开门/关门/锁门/报警命令；不点击控制器网页“初始化”或清卡表；不擅自清卡/初始化控制器。原因与背景见 [CONTROLLER_STALE_CARDS_PLAN.md](CONTROLLER_STALE_CARDS_PLAN.md)。

## 2. 系统架构与模块职责

```text
浏览器 (public/ 纯 HTML/CSS/JS)
        │  HTTP/JSON、CSV（默认 127.0.0.1:8099，无登录鉴权）
        ▼
server.js (Express 4)
  ├─ 静态文件、只读查询 API、CSV 导出
  ├─ 白名单写路由（WRITE_ROUTES，其他非 GET/HEAD 返回 405）
  └─ 全局错误中间件 → lib/error-log.js
        │
        ├─▶ lib/db.js ──(mssql/tedious, TDS 7.1)──▶ SQL Server 2000 AXData (127.0.0.1:1688)
        │      只读 query() + assertReadOnly()；withTransaction() 仅供白名单写模块
        │
        ├─▶ lib/employee-write.js + lib/write-utils.js + lib/card-no.js
        │      人员新增/编辑/软删/启停/黑名单/卡片变更；参数化 SQL + 单事务 + TLog
        │
        ├─▶ lib/dict-write.js
        │      部门 TDeptA / 职位 TJob 新增/编辑/引用检查后物理删除；写 TLog
        │
        └─▶ lib/control-download.js
               └─▶ lib/control-udp.js ──UDP JSON──▶ 旧 AccessMain（当前目标 10.10.0.2:8002，应答接收端口 8001）
```

| 模块 | 职责与关键行为 |
| --- | --- |
| `server.js` | 加载配置与日志设置；静态托管 `public/`；API 路由；分页/筛选/排序白名单；事件、人员、卡片、门、报表、报警、权限组、时段、节假日、错误日志等只读接口；CSV 导出（UTF-8 BOM、`X-Export-Rows`/`X-Export-Truncated`）；`WRITE_ROUTES` 白名单（20 个写端点）；全局错误处理与 500 日志；启动/优雅关闭（关闭 HTTP 与连接池）。 |
| `lib/db.js` | 读取 `ACCESS_CONFIG` 或根目录 `config.json`；连接池配置（`encrypt:false`、`trustServerCertificate:true`、`tdsVersion` 默认 `7_1`、`useUTC:true`、`pool.max=8`、连接超时 10s、请求超时 60s）；把数据库密码登记到错误日志脱敏集合；`assertReadOnly()` 限制单条 `SELECT`、禁止注释/多语句/写与管理关键字；`query()` 参数化查询；`withTransaction()` 单事务回滚；查询/事务失败写 `source=db` 错误日志（4xx 业务错误不记）。 |
| `lib/card-no.js` | 卡号 24 位范围校验：非空必须纯数字且 `0..16777215`；超限提示“卡号超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发”。 |
| `lib/write-utils.js` | 写模块共用参数解析（去空格、长度/类型/日期校验）、日期默认值（登记日期+5 年同月同日 23:59:59，2/29 落到非闰年取 2/28）、`TLog` 写入（`UserCode='admin'`、`Result=1`、`Computer=''`、`msg` 截断 200 字符）、`fail()` 生成可暴露的 4xx 业务错误。 |
| `lib/employee-write.js` | 新增（自动工号 `MAX(CAST(EmployeeCode AS int)) + 1`，仅统计 1–9 位纯数字工号，事务内 `UPDLOCK, HOLDLOCK`；默认部门按名称查“金恒晟科技”；优先复用 `Deleted=1 AND EmployeeCode='' AND EmployeeName=''` 的软删空行并沿用原 `EmployeeID`，否则自增插入），编辑（固定字段白名单、仅卡号变化时校验卡号范围/唯一性、无变化不写库、差异写 `TLog Event='编辑人员资料'`），停用/启用（`EmpEnable`，`TLog Event='注销'/'取消注销'`），黑名单（`isBlackCard`，`TLog Event='黑名单'`），换卡/绑卡/解绑（`CardNo`，`TLog Event='编辑人员资料'`），软删除（`Deleted=1`、`EmpEnable=0`、`isBlackCard=0`，清空工号/姓名/卡号/pin/Birthday/JobID/DeptID/LeaveDate/Note1 等并刷新 `TimeStamp`，写两条 `TLog`）。 |
| `lib/dict-write.js` | `TDeptA`（部门）与 `TJob`（职位）新增/编辑/删除；名称唯一性校验（409）；两表均无软删除列：部门删除前检查 `TEmployee.DeptID` 与 `TUserDept.DeptID` 引用，职位删除前检查 `TEmployee.JobID` 引用，被引用返回 409，未引用物理删除并写 `TLog`（`Event='部门'/'职位'`）。 |
| `lib/control-udp.js` | 旧软件 UDP 客户端：只读解析 `Config.ini` 的 `[RUNCONFIG] ServerPort`（支持 UTF-16LE/UTF-8 BOM/UTF-8，不修改文件）；端口优先级：环境变量 `ACCESS_CONTROL_PORT` > `control.port` > `Config.ini` > 默认 `8005`；`responsePort = port - 1`；用 `netstat -ano -p UDP` 检查目标端口监听（按 `control.host` 匹配）和应答端口是否占用；`enabled = 目标在监听且应答端口空闲`；UDP JSON 发送/等待应答，默认超时 4000ms、重试 0、重试间隔 200ms；仅允许 `DownloadCards`/`DownloadCard`/`Update`；进程内互斥锁一次只允许一条下发；`Result=-1` 成功，其他结果/非法 JSON/超时/端口占用返回 502/503/409，并写 `source=control-download` 错误日志。 |
| `lib/control-download.js` | 下发业务与只读校验：`TUser` 只查询 `UserID/UserCode/UserName`（不读取密码列）；`TControl` 查询控制器；`TEmployee` 校验卡号存在且 `Deleted=0`；`DownloadCards`/`Update` 必须指定正整数 `controlId`；单条 `DownloadCard` 允许 `controlId=0` 表示全部控制器（`Target=""`）；批量 `POST /api/download/cards` 校验 `cards`（去重后 1–50 张）与 `controlIds`（去重后 1–10 台正整数，不支持 0/空数组），预先校验全部卡号与控制器，任一缺失则不发送任何指令，整批持互斥锁按“每张卡 × 每台控制器”串行发送，逐条独立超时，返回逐条结果与汇总；失败日志只记录数量，不记录整批卡号列表。 |
| `lib/error-log.js` | 进程内内存环形缓冲（默认 500 条，启动时从受管文件回载最近 500 条）+ 按本地日期追加 JSONL 到 `logs/error-YYYY-MM-DD.log`（目录默认 `logs/`，可用 `ACCESS_ERROR_LOG_DIR` 覆盖）；保留 10 天；单文件上限 5MB，超限跳过写文件并只告警一次；消息/堆栈/上下文按字节截断；递归脱敏敏感键与字符串并替换已登记的数据库密码；清空内存与受管日志文件（不可恢复，清空动作只在当日文件留一条操作记录、不进内存）；`uncaughtException`/`unhandledRejection` 记录后保持 Node 默认致命行为。 |
| `public/index.html` `public/app.js` `public/styles.css` | 中文前端：11 个页面（概览、进出记录、人员、卡片、报表、报警、权限组、时段/节假日、部门/职位、门/设备、错误日志）与编辑弹窗；无框架、无 CDN；前端异常与 API 网络/5xx 错误通过 `sendBeacon`（降级 `fetch`）上报 `/api/client-errors`；4xx 不上报。 |
| `test/` | `card-range.test.js`、`employee-defaults.test.js`（无数据库写入的单元/静态测试）；`error-log.test.js`（临时配置/临时日志目录，不写真实日志）；`control-download.test.js`（临时配置，只读真实数据库，本地模拟 UDP `18005/18004`，不触碰真实 `8002/8001`）；`employee-create.test.js`（**会真实写库**，创建测试人员并软删清理，需备份与授权）。 |
| `config.example.json` / `config.json` | 配置模板/本机真实配置；`config.json`、`.env`、`*.log`（含 `logs/` 错误日志）、`*.local` 均已被 `.gitignore` 忽略，不入库。 |

## 3. 数据流

### 3.1 只读查询

1. 浏览器请求 `/api/*`（GET/HEAD）。
2. `server.js` 中间件统一加 `Cache-Control: no-store`，校验非 GET/HEAD 是否在白名单；只读查询通过 `server.js` 的固定 SQL 模板拼接允许的筛选/排序片段。
3. `lib/db.js` 的 `query()` 先执行 `assertReadOnly()`：必须以 `SELECT` 开头、不含 `;`、不含 SQL 注释、不含 `insert/update/delete/drop/exec/...` 等关键字和 `sp_`/`xp_` 前缀；随后用 `request.input()` 绑定参数，分页 `TOP` 数字严格整数校验；在 SQL Server 2000 上用 `TOP` 子查询分页。
4. 读取结果经 `server.js` 格式化 JSON 或 CSV：`useUTC:true` 读取的 `datetime` 按 UTC 字段格式化为数据库墙上时间，不做时区转换；事件与报警等使用 `LEFT JOIN` 保证历史门/未匹配人员等仍可显示。

主要只读数据流：
- 概览：`TEmployee` 未删除/正常/停用/删除统计、`TEmployee` 未删除卡片去重数、`TEvent` 今日条数、最新事件时间、`TControl` 在线/启用数、`TDoor` 启用数；另取最近 10 条事件。
- 进出记录：`TEvent` 按 `EventTime DESC, EventID DESC` 筛选分页；关联人员/事件类型/门/控制器；导出 `/api/events.csv` 按当前筛选最多 50000 行。
- 人员/卡片：`TEmployee` 左连 `TDeptA`/`TJob`；`status` 默认仅 `Deleted=0`，可筛选 `active/disabled/blacklist/deleted/all`；排序仅允许固定白名单映射，非法 `sort`/`order` 返回 400；卡片列表仅取非空 `CardNo`。
- 报表：按 `day`/`employee`/`door` 分组聚合；`inCount` = 事件类型 11（进门），`outCount` = 事件类型 10（出门），`otherCount` = 其余；导出最多 50000 组。
- 其他只读页：报警、权限组、门开放时段（可选含 `Deleted=1`）、节假日、门/控制器列表；均不写库。

### 3.2 受控写库

1. 浏览器仅能调用 `server.js` 的 `WRITE_ROUTES` 白名单接口（人员/卡片/部门/职位写接口、三个下载写接口、错误日志清空/前端错误上报）；其他非 GET/HEAD 返回 `405`。
2. 写模块校验请求体字段白名单与值（长度、非负整数、日期、布尔、卡号范围等），在单个数据库事务中执行固定参数化 SQL，并写入 `TLog`；任何校验失败/数据库错误回滚事务。
3. 典型写入：
   - 新增人员：可选复用空白软删行（`Deleted=1 AND EmployeeCode='' AND EmployeeName=''`，沿用原 `EmployeeID`）或插入；工号未传/空时事务内按最大 1–9 位纯数字工号 +1（带锁），手工工号/卡号查重（409）；未传部门按名称查“金恒晟科技”，`deptId=0` 保持未分配；登记日期默认今天，有效期默认登记日期 +5 年 23:59:59（2/29→2/28）。
   - 编辑人员：只处理白名单字段，未提供字段保持不变；卡号仅在发生变化时校验范围与唯一性（历史高卡号员工只改其他字段不被阻塞）；无字段变化时返回 `changed:false` 且不写库不写日志。
   - 停用/启用/黑名单：分别修改 `EmpEnable`/`isBlackCard` 并写 `TLog`；状态未变化返回 409。
   - 软删除人员：不物理删除（`EmployeeDelete` DELETE 触发器会 `ROLLBACK`），清空字段并写 2 条 `TLog`。
   - 部门/职位：无软删除列；重名或仍被引用返回 409；未引用物理删除并写 `TLog`。
4. **写库前必须备份**（见第 8 节）；本应用不改数据库结构，不写 `TEmpDeleted`，不修改旧软件文件。

### 3.3 门禁数据下发（UDP）

1. 页面“门 / 设备”加载 `GET /api/download/status`（只读检测，不发 UDP），确认 `enabled` 与账号可用；按钮在未启用/账号错误/已有下发执行中时禁用。
2. 用户点击下发操作，经二次确认后调用一个写端点：
   - `POST /api/download/all-cards` → `DownloadCards`（指定控制器，`controlId > 0`）
   - `POST /api/download/card` → `DownloadCard`（指定控制器，或 `controlId=0` 全部控制器）
   - `POST /api/download/cards` → 批量 `DownloadCard`（1–50 张卡 × 1–10 台控制器，逐条串行）
   - `POST /api/download/update` → `Update`（更新指定控制器参数，`controlId > 0`）
3. 服务端校验请求体字段白名单与值 → 只读查询 `TEmployee`/`TControl`/`TUser` 校验卡号/控制器/账号 → 解析端口与 `Config.ini` → 用 `netstat` 检查 UDP 监听与应答端口空闲 → 获取进程内互斥锁 → 绑定本机应答端口（`ServerPort - 1`）发送 UDP JSON 到 `control.host:port` → 等待旧软件应答。
4. 发送 JSON 字段：`Cmd`、`ControlID`、`Target`（来自 `TControl.Name`，`ControlID=0` 时为空串）、`UserCode`、`UserID`（来自 `TUser`，只读三列，不读密码）；`DownloadCard` 额外带 `Card`。成功条件为应答 JSON 中 `Result === -1` 且 `Cmd` 不冲突。
5. 返回结果：单条成功/失败响应包含 `cmd`/`target`/`controlId`/`result`/`reply`/`rawReply`/`elapsedMs`/`attempts`/`message`；批量完成返回 HTTP 200 汇总 `{ok,total,cardCount,controllerCount,successCount,failureCount,results}`，每条结果含 `cardNo`、`employeeName`、`controlId`、`controllerName`、`ok`、`cmd`、`result`、`note`、`message`、`elapsedMs`、`reply`/`rawReply`，停用员工条目带 `warning`；部分失败不中断后续条目。
6. **异步受理**：旧软件返回 `Result=-1` 只代表旧软件已受理/处理该请求；实际同步到控制器是异步过程，需结合旧软件 `TLog`（如 `Event='下载人员'` 与完成行）及控制器实际状态核对；本应用不直接连接控制器。
7. 失败/边界：未启用/应答端口占用 503；等待超时/旧软件返回非 -1/非法应答 502；并发下发 409；卡号或控制器不存在 404；参数错误/整批含不存在卡号 400；下发失败/超时写入错误日志（批量只记数量）。

### 3.4 人员写库与旧软件加载关系（重要）

- 通过网页写库**新增或修改人员**后，旧 `AccessMain` 需要**重启**才会重新加载人员数据；本应用不会也不得自动重启旧软件。
- 旧软件**已加载**的人员**改卡片**后可直接下发（`DownloadCard` 验证的是 `TEmployee.CardNo` 且 `Deleted=0`，旧软件按卡号处理）。
- `Update` 只更新控制器参数，**不会重载人员**。
- 操作人员应按此约束安排：需要旧软件识别新增/改人时由负责人按流程重启 `AccessMain`；不要用页面或脚本修改/重启旧软件。

## 4. 数据库连接与配置位置

- 本机配置：`D:\PI\access-control\config.json`（从 `config.example.json` 复制，**已 gitignore，禁止提交**）；可用环境变量 `ACCESS_CONFIG` 指向其他配置文件。配置在 `lib/db.js` 加载时读取，缺少或非法 JSON 会启动失败并给出中文提示。
- 当前本机非敏感配置（2026-12-17 核对，密码不在此记录）：
  - `server.host=127.0.0.1`、`server.port=8099`
  - `database.server=127.0.0.1`、`database.port=1688`、`database.user=sa`、`database.database=AXData`、`database.tdsVersion=7_1`
  - `query.defaultPageSize=50`、`query.maxPageSize=200`、`export.maxRows=50000`
  - `control.host=10.10.0.2`、`control.configIniPath=E:\Program Files\access\智能门禁管理系统\Config.ini`（未设置 `control.port`，从 `Config.ini` 读取到 `8002`，应答端口 `8001`）
  - `errorLog` 使用代码默认值（内存 500、保留 10 天、单文件 5MB、前端上报 30 条/分钟、不记录 4xx），未在配置中覆盖。
- 数据库引擎与连接细节见 [SCHEMA.md](SCHEMA.md) §1：SQL Server 2000 SP4、实例 `.\MJ` TCP 1688、库 `AXData`、TDS 7.1、`useUTC:true`；查询兼容 SQL Server 2000（`TOP` 子查询、`sysobjects`/`INFORMATION_SCHEMA`），不使用 `sys.*`/`OFFSET FETCH`。
- 密码/凭据保护：
  - 数据库密码只在本地 `config.json`；`lib/db.js` 将其登记给 `lib/error-log.js`，日志中出现该字面值时替换为 `[REDACTED]`。
  - `TUser` 仅查询 `UserID`/`UserCode`/`UserName`，不查询/返回/记录 `UserPassWord`；不读取/记录 `TEmployee.pin`/`Password`；请求体不写入错误日志。
  - 仓库任何位置不得出现密码、token、连接字符串密码或 `config.json`/`.env` 实际内容。
- 可选 `errorLog.*` 配置项：`memorySize`、`retentionDays`、`maxFileBytes`、`clientRatePerMinute`、`log4xx`、`log4xxPerMinute`（也可用 `ACCESS_ERROR_LOG_4XX` 覆盖 4xx 开关）；日志目录由 `ACCESS_ERROR_LOG_DIR` 或默认 `<项目>/logs` 决定，不能通过 `config.json` 改目录。

## 5. 旧门禁软件 AccessMain 与 UDP 控制接口关系

### 5.1 当前部署与安装路径

- 当前安装路径：`E:\Program Files\access\智能门禁管理系统`（目录中存在 `AccessMain.exe`、`Config.ini`、`DataConfig.ini`、`Language/`、`Column/` 等）。
- 代码中 `lib/control-udp.js` 的 `DEFAULT_CONFIG_INI` 仍为历史默认值 `D:\Program Files\access\智能门禁管理系统\Config.ini`；**当前部署通过 `config.json` 的 `control.configIniPath` 指向 `E:\Program Files\access\智能门禁管理系统\Config.ini`**。实际以代码默认+当前配置为准，文档不要假设路径为 `D:\`。
- `Config.ini`（只读解析，不修改）的 `[RUNCONFIG] ServerPort=8002`；端口解析成功来源为 `config.ini`，本服务未设置 `control.port`。
- `config.json` 中 `control.host=10.10.0.2`；旧软件 UDP 监听在 `10.10.0.2:8002`（与状态接口检测一致）；应答接收端口为 `ServerPort - 1 = 8001`，当前空闲。
- `GET /api/download/status`（2026-12-17 只读核对）返回：`enabled:true`，目标 `10.10.0.2:8002`，来源 `config.ini`，应答端口 `8001`，监听 `10.10.0.2:8002`，控制器 `ControlID 8=R`、`ControlID 9=L`，`TUser` 账号 `1/admin`，`accountError:null`。此为快照，运行状态变化时请重新调用该接口，不要写死为永久状态。
- 旧软件是否启用 UDP 接口必须在旧软件侧配置 `Config.ini` 的 `[RUNCONFIG] ServerPort` 并重启 `AccessMain` 后生效；本服务只读解析该值，不修改文件、不重启软件。标准文档示例端口为 `8005`（应答 `8004`），**当前环境实际使用 `8002`（应答 `8001`）**；不要盲目把当前环境改成 `8005` 或指向其他地址，除非负责人按环境评估并完成启用/回滚准备。

### 5.2 控制接口边界

- 仅三种数据命令实现并暴露：
  - `DownloadCards`：向指定控制器下发全部卡（必须具体 `controlId > 0`）。
  - `DownloadCard`：下发指定卡；单条接口支持 `controlId=0` 表示全部控制器（`Target=""`）；批量接口逐台列控制器，不支持 0。
  - `Update`：更新指定控制器参数（必须具体 `controlId > 0`）。
- **不提供、不暴露、不测试** `OpenDoor`、`CloseDoor`、`LockDoor`、`SetAlarm`、`RefreshCard` 等任何控制或未文档化命令；未知路径 404，非白名单方法 405。
- 控制器 R/L 的 IP/型号/历史残余卡调查见 [CONTROLLER_STALE_CARDS_PLAN.md](CONTROLLER_STALE_CARDS_PLAN.md)。**老板已决定暂不处理历史残余卡**：严禁点击控制器网页“初始化”或清卡表，不得使用旧软件“初始化/设备初始化”，不得调用未文档化 UDP 命令，不得修改/重启旧软件。
- 旧软件 `Config.ini` / `DataConfig.ini` 中可能存在数据库连接等敏感配置（`DataConfig.ini` 含连接字段）；不要将其中任何凭据、密码、连接串写入仓库、文档、日志或工单。

### 5.3 启用/回滚（仅负责人执行，当前禁止擅自操作）

1. 备份旧软件 `Config.ini`（例如复制为受控备份文件，不提交仓库）。
2. 在旧软件允许的维护窗口内将 `[RUNCONFIG] ServerPort` 设为目标端口（当前环境已是 `8002`，不要无理由修改），保存后重启 `AccessMain`。
3. 检查监听/应答端口：`netstat -ano -p UDP | findstr :<端口>` 与 `GET /api/download/status`；确认 `enabled:true`、目标主机/端口匹配监听地址、应答端口未被占用。
4. 回滚：在旧软件侧恢复 `Config.ini` 原值并重启 `AccessMain`（由负责人操作），确认状态接口恢复 `enabled:false`，此后下发返回 503；回滚不会撤回已写入控制器的数据。不要通过本应用或本仓库脚本修改/重启旧软件。
5. 测试只能使用本地模拟端口（仓库测试固定 `18005/18004`），禁止向真实生产端口发送测试 UDP 包。

## 6. 部署与启停 / 排查

### 6.1 当前本机运行方式

- Windows 计划任务 `AccessControlWeb`：
  - 查看：`schtasks /Query /TN AccessControlWeb /V /FO LIST`
  - 启动：`schtasks /Run /TN AccessControlWeb`
  - 停止：`schtasks /End /TN AccessControlWeb`（会结束任务启动的 Node 进程；执行前确认没有正在进行的写库或下发操作）
  - 计划任务为登录时触发，运行命令 `E:\Program Files\nodejs\node.exe server.js`，起始目录 `D:\PI\access-control`。
- 手动运行：在 `D:\PI\access-control` 执行 `node server.js` 或 `npm start`（需先停止任务以避免端口 8099 冲突）。启动成功控制台输出：`[access-control] 只读门禁查询服务已启动: http://127.0.0.1:8099 (DB 127.0.0.1:1688/AXData)`（不输出密码）。
- 进程响应 `SIGINT`/`SIGTERM` 时关闭 HTTP 服务并关闭数据库连接池后退出；正常退出不会影响旧软件或控制器。
- 仅重启 Web 应用即可加载代码/配置变更；**不要重启或修改 `AccessMain`、SQL Server 或控制器**，除非负责人按独立运维流程批准。
- 端口核对：`netstat -ano | findstr :8099` 应看到 `127.0.0.1:8099` LISTENING；`curl http://127.0.0.1:8099/api/health` 可检查数据库连通性（返回 `db`、`readonly:false`、`readOnlyQuery:true`、`writeEndpoints`、`serverTime`）。

### 6.2 部署检查清单

- Node.js >= 18；`node_modules` 已安装（Express 4、`mssql` 11）。
- 本机 `config.json` 存在且合法、权限受控；数据库 `127.0.0.1:1688`/`AXData` 可连；不要把 `config.json` 复制进仓库或提交。
- 前端静态文件 `public/index.html`/`app.js`/`styles.css` 存在；无 CDN 外网依赖。
- 若启用下发：旧软件 `Config.ini` 路径在 `control.configIniPath` 正确、`[RUNCONFIG] ServerPort` 与 `control.host`/实际监听地址一致、应答端口 `ServerPort-1` 未被占用；通过 `GET /api/download/status` 确认（不要为了检查而发送真实 UDP 包）。
- 日志目录 `logs/` 可写（错误日志模块自动创建）；确认当前用户对工作目录有读写权限。
- `config.json`、`.env`、`*.log`（含 `logs/` 错误日志）、`*.local` 不入库；提交前检查 `git status --ignored` 与历史。

### 6.3 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 页面无法打开 / 连接被拒绝 | 查计划任务 `AccessControlWeb` 状态与上次结果；`netstat -ano | findstr :8099`；检查 `server.log`/`server.err.log`（仓库根目录，已忽略；若存在）或计划任务输出；确认 `config.json` 存在且合法；不要直接改端口以外的旧软件配置。 |
| `/api/health` 数据库失败 / 500 | 检查 SQL Server 2000 服务/实例 `.\MJ` TCP 1688 是否监听、`config.json` 数据库地址/账号（密码不打印）；查看“错误日志”页或 `logs/error-YYYY-MM-DD.log` 的 `source=db` 记录；SQL 查询是否被 `assertReadOnly()` 拒绝（只应执行固定 SELECT）。 |
| 写操作返回 400/409 | 400 多为字段长度/格式/日期/卡号范围（0..16777215）/外键不存在；409 多为工号/卡号重复、员工已删除或状态未变化、部门/职位仍被引用、已有下发执行中。按响应中文说明修正；不要绕过接口直接改库。 |
| 写操作 500 | 查错误日志 `source=db`/`http`、数据库连接与权限；写库前确认已备份；不要盲目重复提交（可能已经提交成功，先查询确认）。 |
| 下发按钮禁用 / 503 | 看“门 / 设备”顶部状态或 `GET /api/download/status`：`enabled` 为 false 时看 `enableHint`（目标端口未监听、`control.host` 与监听地址不匹配、应答端口 `ServerPort-1` 被占用、`Config.ini` 路径或 `ServerPort` 问题、账号配置错误）；不要修改/重启旧软件，交由负责人处理。 |
| 下发 502 / 超时 / Result != -1 | 检查旧软件是否运行、`TLog` 是否出现 `下载人员` 等记录及错误、目标控制器是否在线（库内 `Online` 非实时，需现场/旧软件确认）；默认不重试，先在旧软件/控制器侧确认再决定是否重试，避免重复下发。 |
| 下发 409 | 已有单条或批量指令在执行（进程内互斥锁），等其结束后重试；不要绕过页面并发调用。 |
| 批量下发部分失败 | 查看页面逐条结果表的 `Result`、`Note/错误`、耗时；HTTP 200 表示批次已执行完，`ok:false` 表示存在失败条目；必要时查旧软件 `TLog` 与控制器状态，结合错误日志中 `control-download` 汇总记录（仅数量）。 |
| 人员新增/修改后旧软件不识别 | 旧软件需重启才重新加载人员；已加载人员改卡可直接下发；`Update` 不重载人员。由负责人按流程决定是否重启 `AccessMain`，本应用不会重启。 |
| 错误日志页为空或数据少 | 内存仅保留最近 500 条；清空会删除受管 `logs/error-*.log` 且不可恢复；重启会从文件回载最近 500 条；清空后的操作只在当日文件留痕、不显示在列表中。 |
| 页面报“卡号超范围”或卡号显示“超范围” | 24 位上限 `16777215`；新增/换卡必须重新输入范围内卡号；历史高卡号编辑其他字段不修改卡号时可保存；历史 10 位老卡号不要通过清卡/初始化处理，参见控制器方案文档。 |

## 7. 日志与错误日志

- **结构化诊断日志**（`lib/error-log.js`，页面“错误日志”）：
  - 条目字段：`id`、`time`（ISO UTC，页面按本地时间显示）、`level`（`error`/`warn`）、`source`（`server`/`http`/`db`/`control-download`/`client`/`uncaught`）、`message`（≤2048 字节）、`stack`（≤4096 字节）、`context`（脱敏 JSON，约 ≤8KB，超限截断并标 `truncated`/`preview`）、`requestId`（可选，取 `X-Request-Id`）。
  - 存储：内存环形缓冲最近 500 条；启动时从最新受管文件回载最多 500 条；按本地日期追加 JSONL 到 `logs/error-YYYY-MM-DD.log`；保留最近 10 天；单文件上限 5MB（超限跳过写文件、控制台告警一次并在内存追加 `operation=file-size-limit` 警告）；所有写文件/序列化异常不拖垮请求。
  - 捕获点：请求 500（全局错误中间件，不记录请求体）；`lib/db.js` 查询/事务失败（仅 SQL 前 200 字符预览，不记参数值）；下发失败/超时/未启用/批量汇总；进程级 `uncaughtException`/`unhandledRejection`（记录后保持 Node 默认退出行为）；前端 `window.onerror`/`unhandledrejection`/API 网络错误与 5xx（4xx 不上报）。
  - 脱敏：递归键名与字符串替换密码/token/Cookie/Authorization/连接串等；已登记数据库密码字面值替换；不记录请求体、不读取人员密码或 `TUser.UserPassWord`；批量日志不记录整批卡号列表。
  - 接口：`GET /api/error-logs`（筛选/分页，`format=csv`）、`GET /api/error-logs/export.csv`（UTF-8 BOM，防公式注入前缀 `'`）、`DELETE /api/error-logs` / `POST /api/error-logs/clear`（清空内存+删除受管文件，写一条清空操作到当日文件）、`POST /api/client-errors`（仅 JSON，字段/长度白名单，每 IP 默认 30 条/分钟，超限 429）。4xx 记录默认关闭，可用 `errorLog.log4xx=true` 或 `ACCESS_ERROR_LOG_4XX=1` 开启并按分钟限流。
- **运行控制台日志**：`server.js` 用 `console.log` 输出启动、增删改、清空日志等操作摘要（不输出密码）；当前工作目录下存在 `server.log`/`server.err.log`（已被 `.gitignore` 忽略），排查时可查看，但不要据此假定计划任务一定做了重定向；计划任务本身可用任务计划程序/`schtasks` 查询状态与上次结果。
- **旧软件日志**：`TLog` 表记录旧软件自身操作（如 `Event='下载人员'`、人员编辑/删除等），本应用没有通用 `TLog` 查看页；核对下发是否真正完成、旧软件是否加载/处理，应在旧软件界面或通过受控只读 SQL 查看 `TLog`。本应用自身写库操作也会向 `TLog` 写入记录（`UserCode='admin'`、`Event` 按操作类型、`Result=1`、`Computer=''`）。
- `logs/` 目录、所有 `*.log` 已被 `.gitignore` 忽略，不提交；日志中也不应出现凭据，发现疑似敏感内容时不要复制进工单/仓库，及时脱敏并检查脱敏规则。

## 8. 备份与回滚

### 8.1 数据库备份（任何写库前必须）

- 使用有权限的 SQL Server 账号做完整备份并校验（示例路径，按日期命名；当前已有历史备份位于 `D:\PI\backup\`，详见 `SCHEMA.md` §5.1）：

```sql
BACKUP DATABASE AXData TO DISK = 'D:\PI\backup\axdata-before-<变更>-<日期>.bak' WITH INIT;
RESTORE VERIFYONLY FROM DISK = 'D:\PI\backup\axdata-before-<变更>-<日期>.bak';
```

- 备份文件不要放进仓库或同步到公开目录；保留受控离线副本。写库测试/页面验证前先记录基线、验证后核对受影响表；不要用未备份的写操作做试验。
- 恢复会覆盖生产库，风险极高：需先停止旧门禁软件、确认无人使用，再按 `SCHEMA.md` 的 `SINGLE_USER` / `RESTORE WITH REPLACE` / `MULTI_USER` 流程由负责人执行；恢复前确认备份时间点与业务损失。

### 8.2 应用回滚

- 代码变更可通过 git 回退到上一稳定提交后重启 Web（计划任务或手动进程）；本应用不修改数据库结构，不需要 SQL 迁移脚本。
- 配置变更前保留本机 `config.json` 受控备份（不要提交）；回滚时恢复配置并重启 Web。
- 停止/重启 Web 前确认没有进行中的写库或下发请求。

### 8.3 数据下发回滚

1. 停止使用页面下发；如需彻底关闭接口，由负责人在旧软件侧用备份恢复 `Config.ini`（或删除/恢复 `[RUNCONFIG] ServerPort` 原值）并重启 `AccessMain`；确认 `GET /api/download/status` 返回 `enabled:false`，下发返回 503 且不再发送 UDP 数据。
2. 回滚控制接口开关**不会撤回已写入控制器的数据**；如需恢复控制器内卡/参数，需由负责人在确认数据库与控制器状态后，使用旧软件官方“下载卡数据/更新参数”功能按数据库重新下发。
3. 控制器历史残余卡清理/初始化方案尚未获准执行（且老板已决定暂不处理）：禁止点击控制器网页“初始化”/清卡表，禁止修改/重启旧软件；详见 [CONTROLLER_STALE_CARDS_PLAN.md](CONTROLLER_STALE_CARDS_PLAN.md)。

## 9. 已完成条目与未做事项

### 9.1 已完成（代码/文档现状）

- 只读查询：概览、进出记录（筛选/分页/CSV）、人员/卡片查询（筛选/状态/排序）、门/控制器、报表（每日/每人/每门 + CSV）、报警、权限组、开放时段/节假日。
- 白名单写库：人员新增（自动工号预填/后端自动生成、姓名可空、默认部门、默认登记日期/有效期 +5 年、卡号 24 位范围与唯一性校验、复用软删空行）、编辑、停用/启用、黑名单、换卡/绑卡/解绑、软删除；部门/职位新增/编辑/引用检查删除；固定参数化 SQL、单事务、写 `TLog`。
- 卡号 24 位范围校验（`lib/card-no.js`，新增/编辑卡号变化/换卡均校验；`GET /api/cards` 与人员列表显示超范围标记）。
- 人员/卡片表头白名单排序；搜索/筛选/分页。
- 门禁数据下发：`DownloadCards`/`DownloadCard`/`Update` 三种命令、状态检测、单台/全部控制器逐台顺序操作、单卡下发、批量（最多 50 卡 × 10 控制器、二次确认、逐条结果）、互斥锁、默认不重试、错误日志。
- 错误日志/诊断：脱敏、内存缓冲、按天 JSONL、轮转/上限/清空、前端错误上报限流、500/进程异常捕获、页面查询/展开/导出。
- 文档：`README.md`、`docs/HANDOVER.md`、`docs/USAGE.md`、`docs/HTTP_API.md`、`docs/SCHEMA.md`、`docs/CONTROLLER_STALE_CARDS_PLAN.md`。
- 测试：卡号范围、新增默认值、错误日志、下发（本地模拟 UDP）、人员新增集成（会写真实库，需授权）。

### 9.2 未做 / 待负责人决策或后续事项

- 登录鉴权、HTTPS、局域网访问控制、操作审计页面（当前无鉴权，仅本机使用）。
- 查询/写库账号分离（当前沿用 `sa`；建议运维允许时拆分最小权限账号）。
- 人员批量导入、人员/卡片列表 CSV 导出、照片缩略图（`EventPhoto` 目录当前无文件）、节假日维护、通用 `TLog` 查看页。
- 旧软件人员重载自动化：当前设计为不触碰旧软件，需负责人手工重启 `AccessMain` 后重新加载人员。
- 控制器 R/L 历史残余卡清理/初始化：老板已决定暂不处理；后续如需处理必须先按 [CONTROLLER_STALE_CARDS_PLAN.md](CONTROLLER_STALE_CARDS_PLAN.md) 获厂家确认、备份与批准，当前禁止执行。
- 历史 10 位老卡号/超过 24 位卡号及低 24 位冲突：库内仍存在历史老卡号（具体数量/现状本次未复核，既有基线参见 `CONTROLLER_STALE_CARDS_PLAN.md` 2026-12-16 只读记录）；是否换卡/校正卡号待业务决策，本应用不自动修改历史卡号。
- 真实控制器下发验证：仓库测试均使用本地模拟 UDP（`18005/18004`），真实 `10.10.0.2:8002` 下发需负责人按环境复核后执行，并结合旧软件 `TLog`/控制器页面验收。
- 数据库备份自动化、日志集中收集/告警；当前备份/恢复为手工受控流程。

## 10. 已知限制与风险

1. **无登录鉴权**：任何能访问 `127.0.0.1:8099` 的人都能执行写库与下发操作；默认只监听本机，非必要不要改为 `0.0.0.0`。
2. **写库风险**：人员/卡片/部门/职位写操作直接修改生产 `AXData` 并写 `TLog`；无数据库唯一约束保障工号/卡号唯一（应用事务内校验）；旧软件同时在写事件/日志；写库前必须备份，避免与旧软件人员编辑同时操作。
3. **卡号 24 位截断与历史老卡号**：旧 `AccessMain` 按低 24 位截断，超过 `16777215` 的卡号会让单卡下发失败；网页已限制新输入范围，但库内仍有历史 10 位老卡号和低 24 位重复风险（基线见 `CONTROLLER_STALE_CARDS_PLAN.md`），控制器仅能区分低 24 位，清理控制器也不能解决该数据问题。
4. **R/L 控制器历史残余卡**：数据库约 893 行但控制器内卡更多；当前不处理，严禁初始化/清卡表/清卡/使用未文档化命令；不得修改/重启旧软件。
5. **下发异步且可能覆盖控制器数据**：`Result=-1` 仅代表旧软件应答成功，需核对旧软件 `TLog` 与控制器；默认不重试，超时后旧软件可能已处理，先确认再重试；超时/失败/未启用写错误日志。
6. **旧软件人员加载时机**：网页新增/修改人员后旧软件需重启才重新加载；旧软件已加载人员改卡片可直接下发；`Update` 只更新控制器参数不重载人员；重启旧软件必须由负责人执行。
7. **配置路径差异**：代码默认 `Config.ini` 路径为 `D:\...`，本机实际配置为 `E:\...`；排查以 `config.json`、代码与 `GET /api/download/status` 为准，不要凭历史文档猜测路径。
8. **端口/进程依赖**：状态检测依赖 Windows `netstat -ano -p UDP`；如果 `netstat` 不可用则 `enabled:false` 并提示未启用；应答端口 `ServerPort-1` 必须空闲；进程内互斥锁只在单个 Node 进程内有效，不要多实例同时监听或并发下发同一环境。
9. **SQL Server 2000 限制**：无 `OFFSET/FETCH`、无 `sys.*`；分页用 `TOP` 子查询，页码上限 10000，大页码/大范围报表较慢；事件表约 60 万行且持续增长，模糊搜索（姓名/工号/卡号）可能扫描较慢。
10. **数据展示限制**：`TControl.Online` 是库内字段而非实时探测；照片文件目录为空，仅显示 `PhotoFileName`；`THoliday` 当前 0 行；`TAlarm` 当前报警类型单一（参见 `SCHEMA.md`）；历史事件门 ID 不在 `TDoor` 显示 `门#N`；`EmployeeID=0` 显示“未匹配”；时间按库内墙上时间显示不加时区转换。
11. **导出/分页限制**：CSV 单次最多 50000 条/组（超出截断并提示）；人员/卡片列表无 CSV；只读接口与写接口响应带 `Cache-Control: no-store`。
12. **错误日志限制**：页面只查内存最近 500 条（重启回载最近 500 条）；磁盘按天保留 10 天；单文件 5MB 超限仅内存保留并告警；清空不可恢复；4xx 默认不记录；前端错误上报每 IP 每分钟限 30 条且失败不重试。
13. **文档/数据时效**：`SCHEMA.md` 与 `CONTROLLER_STALE_CARDS_PLAN.md` 中行数/基线为探查时点数据，运行中数据库会变化；当前 `TEmployee` 约 893 行（含空白软删测试行），具体实时状态请以只读查询为准。

## 11. 禁止事项（再次明确）

- 禁止在仓库、提交历史、日志、文档中写入密码、凭据、token、连接字符串密码、`config.json`/`.env` 实际内容。
- 禁止修改 `E:\Program Files\access\智能门禁管理系统\` 下任何文件/配置，禁止修改/重启旧软件。
- 禁止直接连接/修改门禁控制器 IP，禁止发送未文档化 UDP 命令或任何开门/关门/锁门/报警控制命令。
- 禁止点击控制器网页“初始化”/清卡表，禁止清卡/初始化控制器。
- 禁止未备份就执行写库；禁止绕过白名单接口直接改数据库；禁止用生产端口/真实控制器做测试。
- 禁止在未获负责人批准时运行会写真实库的测试（如 `test/employee-create.test.js`）或真实下发验证。
