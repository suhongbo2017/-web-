# 门禁数据查询与人员管理

一个对接现有门禁软件数据库（SQL Server 2000，库 `AXData`）的 Web 数据查询与维护应用。用于查询人员、卡片、门/控制器、进出记录、报警、权限组、开放时段/节假日与报表统计并导出 CSV，并支持**人员新增/编辑/软删除、停用/启用、黑名单、卡片绑定/换卡/解绑，以及部门/职位维护**（写 `TEmployee`、`TDeptA`、`TJob`、`TLog`）；另提供经旧软件官方 UDP 接口的**门禁数据下发**（仅 `DownloadCards`/`DownloadCard`/`Update` 三种数据命令）。

- 不修改现有门禁软件（`D:\Program Files\access\`）的任何文件、配置或服务，不直接连接/修改门禁控制器；**数据下发仅通过旧软件官方 UDP 接口**（仅 `DownloadCards` / `DownloadCard` / `Update` 三种数据命令，不提供开门/关门/锁门/报警等控制），需操作者先在旧软件 `Config.ini` 的 `[RUNCONFIG]` 启用 `ServerPort` 并重启 `AccessMain`；本服务只读查询 `ServerPort`。
- 写接口全部白名单化（人员/卡片/部门/职位维护 + 门禁数据下发 + 错误日志清空/前端错误上报），人员/部门/职位写操作全部参数化且写在单个事务中并写 `TLog`；其余查询层仍只允许单条 SELECT，非白名单方法返回 `405`。
- 新增**错误日志（诊断）**：捕获请求 500、数据库、门禁下发、未捕获异常与前端错误，脱敏后写入内存环形缓冲（最近 500 条，供页面筛选）与 `logs/error-YYYY-MM-DD.log`（JSONL，保留 10 天，单文件 5MB 上限）；页面“错误日志”可筛选、展开堆栈/上下文、导出 CSV、清空。
- 删除人员采用与旧软件一致的**软删除**（`Deleted=1`、`EmpEnable=0`、`isBlackCard=0`，清空工号/姓名/卡号等并写 `TLog`）；`TEmployee` 上有 `EmployeeDelete` DELETE 触发器会 `ROLLBACK`，不存在物理删除。
- 部门/职位字典表（`TDeptA`/`TJob`）经查证**没有软删除列**：仅允许在未被员工/用户引用时物理删除（引用中返回 `409`），并写 `TLog`。
- 无 CDN 依赖，前端静态资源全部本地提供，可离线使用。

数据库结构、字段语义与写库边界见 [`docs/SCHEMA.md`](docs/SCHEMA.md)，新接口明细见 [`docs/HTTP_API.md`](docs/HTTP_API.md)。

## 功能

| 页面 | 内容 |
| --- | --- |
| 概览 | 人员数（正常/停用/删除）、卡片数、今日进出条数、最新事件时间、在线控制器数（库内 `Online` 字段）、门数量；最近 10 条进出记录 |
| 进出记录 | 按时间范围、人员姓名/工号、卡号、门、事件类型筛选；倒序分页；照片列显示库内 `PhotoFileName`（文件缺失时仅列文件名）；按当前筛选导出 CSV |
| 人员 | 按姓名/工号/卡号、部门、状态搜索分页；显示工号、姓名、卡号、部门、职位、状态、登记日期、有效期；支持新增（工号自动预填下一个可用号且必填可改、姓名可空、部门默认金恒晟科技、登记日期默认今天、有效期默认登记日期 +5 年、卡号唯一性校验）、每行**编辑**（姓名/工号/卡号/部门/职位/性别/出生日期/有效期/备注）、**停用/启用**（`EmpEnable`）、**移入/移出黑名单**（`TEmployee.isBlackCard`）、软删除（确认框显示姓名/工号/卡号） |
| 卡片 | 卡号、持有人、工号、部门、状态、有效期；支持关键字/部门/状态筛选；每行支持**换卡/绑卡**与**解绑**（即修改 `TEmployee.CardNo`，重复 409） |
| 报表 | 进出记录按时间范围/人员/卡号/门/事件类型筛选，支持**每日/每人/每门**汇总（记录数、进门/出门/其他、涉及人员/门数、最早/最晚时间），分页并可导出 CSV |
| 报警 | 只读查询 `TAlarm`（时间范围/门/报警类型/关键字筛选 + 分页），报警类型名来自 `TEventType` |
| 权限组 | 只读展示 `TACCESS` 与 `TAccessItems`（权限组关联的门/控制器） |
| 时段 / 节假日 | 只读展示 `TDoorTime`（可勾选显示 `Deleted=1` 的 30 条历史时段）与 `THoliday`（当前 0 行） |
| 部门 / 职位 | 维护 `TDeptA`/`TJob`：新增、改名/编码/备注、删除（被引用返回 409；未引用物理删除并写 `TLog`） |
| 门 / 设备 | 门列表（名称、所属控制器、IP:端口、启用、在线、反潜、最后更新）与控制器列表（序列号、类型、IP:端口、启用、在线、最后更新时间）；**门禁数据下发**（仅 `DownloadCards` / `DownloadCard` / `Update`，二次确认、等待/结果/错误提示；未启用时显示启用步骤）。支持**按人/卡搜索多选 + 多控制器批量下发**：搜索姓名/工号/卡号勾选多张卡片（仅“正常”状态可选，停用/黑名单标注不可选），复选框选择控制器（支持全选），二次确认后逐条展示每张卡 × 每台控制器的成功/失败与旧软件 Note/错误 |
| 错误日志 | 诊断日志列表（时间/级别/来源/消息，最新在前）；按级别、来源、关键字、日期起止筛选与分页；点击行展开堆栈与 context（只读、保留换行）；导出 CSV、清空（二次确认、不可恢复）；提供“测试前端上报”按钮验证 `window.onerror`/`unhandledrejection`/API 失败上报链路 |

## 技术栈

- Node.js（实测 v26.15，要求 >= 18）
- Express 4（静态页面 + JSON API）
- `mssql` 11 / tedious（`encrypt:false`、`trustServerCertificate:true`、`tdsVersion:"7_1"`）
- 纯前端 HTML/CSS/JS（`public/`，无框架、无 CDN）

## 目录结构

```text
.
├── package.json
├── server.js             # Express 服务、查询 API、报表/导出与白名单写路由
├── lib/db.js             # 配置加载、连接池、只读 query() 封装、事务封装
├── lib/write-utils.js    # 写模块共用工具（参数解析、日期、TLog 写入）
├── lib/employee-write.js # 人员新增/编辑/软删除/状态/黑名单/卡片白名单参数化 SQL
├── lib/dict-write.js     # 部门 TDeptA / 职位 TJob 白名单参数化 SQL
├── lib/control-udp.js    # 旧软件 UDP 控制接口客户端（Config.ini 只读、端口检测、超时/重试/并发锁）
├── lib/control-download.js # 门禁数据下发（TControl/TUser/TEmployee 只读查询与三种数据命令）
├── lib/error-log.js      # 错误日志（脱敏、内存环形缓冲、JSONL 按天文件、轮转/清空、进程异常钩子）
├── test/control-download.test.js # 模拟 UDP 18005/18004 的下发接口测试（不触碰真实端口与数据）
├── test/employee-defaults.test.js # 新增员工默认值单元测试（+5 年、2/29、表单必填属性）
├── test/employee-create.test.js   # 新增员工真实写库集成测试（自建测试记录，验证后软删清理）
├── test/error-log.test.js        # 错误日志脱敏/环形缓冲/查询分页/CSV/清空/client-errors 限流/500 捕获测试
├── logs/                 # 运行时错误日志目录（error-YYYY-MM-DD.log，*.log 已 gitignore）
├── public/
│   ├── index.html        # 中文界面
│   ├── styles.css        # 深色主题样式
│   └── app.js            # 页面逻辑（fetch API、筛选、分页、导出、编辑弹窗）
├── config.example.json   # 配置模板（不含真实密码）
├── config.json           # 本地真实配置（已 .gitignore，不提交）
├── docs/SCHEMA.md        # AXData 表结构、字段语义与写库边界
├── docs/HTTP_API.md      # v3 新接口说明（人员/卡片/部门/职位/报表/报警等）
└── README.md
```

## 安装与启动

```bash
npm install
cp config.example.json config.json   # Windows: copy config.example.json config.json
# 编辑 config.json，填写数据库密码
node server.js                        # 或 npm start
```

启动后访问：`http://127.0.0.1:8099`

- 默认只监听本机 `127.0.0.1:8099`（端口 8099 已确认空闲）。
- 如需局域网访问，可在 `config.json` 将 `server.host` 改为 `0.0.0.0`；本应用**没有登录鉴权**，开放前请自行评估网络边界。
- `config.json`、`.env` 已在 `.gitignore` 中，密码不会进入仓库或日志。

## 配置

`config.json`（从 `config.example.json` 复制，本文件不提交）：

| 字段 | 说明 | 示例/默认 |
| --- | --- | --- |
| `server.host` | 监听地址 | `127.0.0.1` |
| `server.port` | 监听端口 | `8099` |
| `database.server` | SQL Server 地址（实例 `.\MJ` 的 TCP 端口为 1688） | `127.0.0.1` |
| `database.port` | TCP 端口 | `1688` |
| `database.user` | 数据库账号 | `sa` |
| `database.password` | 数据库密码 | 在本地 `config.json` 中填写，不提交 |
| `database.database` | 数据库名 | `AXData` |
| `database.tdsVersion` | SQL Server 2000 使用 TDS 7.1 | `7_1` |
| `query.defaultPageSize` | 默认每页条数 | `50` |
| `query.maxPageSize` | 每页最大条数 | `200` |
| `export.maxRows` | CSV 单次导出上限 | `50000` |
| `control.host` | 旧软件 UDP 控制接口目标地址（不直接连控制器） | 默认 `127.0.0.1` |
| `control.port` | 可选：显式覆盖 UDP 控制端口；未设置时读旧软件 `Config.ini` 的 `[RUNCONFIG] ServerPort`，再缺省用 `8005` | `18005`（仅测试）/默认 `8005` |
| `control.bindHost` | 本机接收应答（`ServerPort-1`）绑定的地址 | 默认 `0.0.0.0` |
| `control.timeoutMs` | 单次等待应答超时（毫秒） | 默认 `4000`（范围 300–30000） |
| `control.retries` | 发送超时后的重试次数（默认 0，避免重复下发） | 默认 `0`（范围 0–5） |
| `control.retryDelayMs` | 重试间隔（毫秒） | 默认 `200` |
| `control.configIniPath` | 旧软件 `Config.ini` 路径（只读，仅解析 `[RUNCONFIG] ServerPort`） | 默认 `D:\Program Files\access\智能门禁管理系统\Config.ini` |
| `control.userId` / `control.userCode` | 可选：指定下发使用的 `TUser` 账号；不设置时取 `TUser` 第一行 | 当前库为 `1` / `admin` |
| `errorLog.memorySize` | 可选：内存环形缓冲条数（10–5000） | 默认 `500` |
| `errorLog.retentionDays` | 可选：受管日志文件保留天数（1–365） | 默认 `10` |
| `errorLog.maxFileBytes` | 可选：单文件字节上限，超限后跳过写文件并告警一次 | 默认 `5242880`（5MB） |
| `errorLog.clientRatePerMinute` | 可选：`POST /api/client-errors` 每 IP 每分钟上限（1–600） | 默认 `30` |
| `errorLog.log4xx` | 可选：是否记录 HTTP 4xx（保守默认关闭，避免业务校验刷屏）；也可用环境变量 `ACCESS_ERROR_LOG_4XX=1` 开启 | 默认 `false` |
| `errorLog.log4xxPerMinute` | 可选：开启 `log4xx` 后每分钟最多记录的 4xx 条数（1–600） | 默认 `30` |

也可用环境变量 `ACCESS_CONFIG` 指定其它配置文件路径。数据下发还支持测试/运维覆盖：`ACCESS_CONTROL_PORT`、`ACCESS_CONTROL_HOST`、`ACCESS_CONTROL_BIND_HOST`、`ACCESS_CONTROL_TIMEOUT_MS`、`ACCESS_CONTROL_RETRIES`、`ACCESS_CONTROL_RETRY_DELAY_MS`、`ACCESS_CONTROL_CONFIG_INI`（优先级：环境变量 > `config.json` 的 `control.port` > `Config.ini [RUNCONFIG] ServerPort` > 默认 `8005`）。`TUser` 仅查询 `UserID`/`UserCode`/`UserName`，不查询、不返回、不记录密码字段。

## API

除下表白名单写接口（人员/卡片/部门/职位维护、门禁数据下发、错误日志清空/前端错误上报）外，其余非 GET/HEAD 方法返回 `405`；响应均带 `Cache-Control: no-store`。新接口字段与错误码明细见 [`docs/HTTP_API.md`](docs/HTTP_API.md)。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `GET /api/health` | GET | 数据库连通性检查（`readonly:false`、`readOnlyQuery:true`、`writeEndpoints` 白名单列表） |
| `GET /api/overview` | GET | 概览统计（人员总数为未删除数，另列已删除数） |
| `GET /api/meta` | GET | 筛选项：部门、职位、门（含历史门）、事件类型、报警类型；另含新增员工默认值 `nextEmployeeCode`、`defaultDeptId`（按名称查「金恒晟科技」）、`defaultDeptName` |
| `GET /api/events` | GET | 进出记录分页查询 |
| `GET /api/events.csv` | GET | 按当前筛选导出 CSV（UTF-8 BOM，上限 50000 行，响应头 `X-Export-Rows` / `X-Export-Truncated`） |
| `GET /api/employees` | GET | 人员分页查询（支持 `q`/`dept`/`status`/`sort`/`order`，默认 `EmployeeID` 升序；默认 `Deleted=0`，`status=deleted/all` 可查软删除行；含职位/性别/生日/启用/黑名单标记） |
| `GET /api/employees/next-code` | GET | 只读取号：返回 `{ ok:true, nextEmployeeCode:"11273" }`（当前最大可转 int 纯数字工号 +1） |
| `GET /api/cards` | GET | 卡片分页查询（支持 `q`/`dept`/`status`/`sort`/`order`，默认 `EmployeeID` 升序） |
| `GET /api/doors` | GET | 门与控制器列表 |
| `GET /api/departments` / `GET /api/jobs` | GET | 部门/职位字典列表（含员工引用计数） |
| `GET /api/access-groups` | GET | 权限组 `TACCESS` 与 `TAccessItems` 只读列表 |
| `GET /api/door-times` | GET | 门开放时段 `TDoorTime` 只读列表（`includeDeleted=1` 含历史删除行） |
| `GET /api/holidays` | GET | 节假日 `THoliday` 只读列表（当前 0 行） |
| `GET /api/alarms` | GET | 报警记录 `TAlarm` 只读分页查询（`from`/`to`/`door`/`alarmType`/`q`） |
| `GET /api/reports/events` | GET | 进出记录汇总报表（`groupBy=day/employee/door` + 事件筛选 + 分页） |
| `GET /api/reports/events.csv` | GET | 报表 CSV 导出（UTF-8 BOM，上限 50000 组） |
| `POST /api/employees` | POST | 新增员工（JSON，写入 `TEmployee` + `TLog`），返回新建 `EmployeeID` |
| `PUT /api/employees/:id` | PUT | 编辑未删除员工（姓名/工号/卡号/部门/职位/性别/出生日期/有效期/备注），写 `TLog` `Event=编辑人员资料` |
| `POST /api/employees/:id/status` | POST | 停用/启用（`EmpEnable`，`{enabled:true/false}`），写 `TLog` `Event=注销/取消注销` |
| `POST /api/employees/:id/blacklist` | POST | 移入/移出黑名单（`TEmployee.isBlackCard`，`{blacklisted:true/false}`），写 `TLog` `Event=黑名单` |
| `PUT /api/employees/:id/card` | PUT | 绑定/换卡（`{cardNo}`，纯数字 0..16777215，重复 409），写 `TLog` `Event=编辑人员资料` |
| `DELETE /api/employees/:id/card` | DELETE | 解绑卡片（清空 `CardNo`），写 `TLog` `Event=编辑人员资料` |
| `DELETE /api/employees/:id` | DELETE | 软删除员工（按旧软件语义置 `Deleted=1`/`EmpEnable=0`/`isBlackCard=0`、清空工号/姓名/卡号 + 写 2 条 `TLog`） |
| `POST/PUT/DELETE /api/departments[/:id]` | 写 | 部门新增/改名/删除（TDeptA 无软删除列；被引用返回 409，未引用物理删除并写 `TLog`） |
| `POST/PUT/DELETE /api/jobs[/:id]` | 写 | 职位新增/改名/删除（TJob 无软删除列；被引用返回 409，未引用物理删除并写 `TLog`） |
| `GET /api/download/status` | GET | 门禁软件 UDP 接口状态（目标/应答端口、监听检测、配置来源、控制器列表、`TUser` 脱敏账号摘要、启用提示） |
| `POST /api/download/all-cards` | POST | `DownloadCards`：向指定控制器下发全部卡，请求体仅 `{controlId}`（正整数） |
| `POST /api/download/card` | POST | `DownloadCard`：下发指定卡，请求体仅 `{controlId, cardNo}`（`controlId=0` 表示全部控制器，`cardNo` 数字串） |
| `POST /api/download/cards` | POST | 批量 `DownloadCard`：请求体仅 `{cards, controlIds}`（卡号 1–50 张、控制器 1–10 台，去重；逐张卡 × 每台控制器串行下发并返回逐条结果，详见 `docs/HTTP_API.md`） |
| `POST /api/download/update` | POST | `Update`：更新指定控制器参数，请求体仅 `{controlId}`（正整数） |
| `GET /api/error-logs` | GET | 错误日志查询（`level`/`source`/`q`/`from`/`to`/`page`/`pageSize`，最新在前；`format=csv` 可导出 CSV） |
| `GET /api/error-logs/export.csv` | GET | 按当前筛选导出错误日志 CSV（UTF-8 BOM，防公式注入前缀 `'`） |
| `DELETE /api/error-logs` / `POST /api/error-logs/clear` | 写 | 清空内存日志并删除 `logs/` 下全部受管 `error-*.log`，写一条清空操作记录到当日文件（不可恢复） |
| `POST /api/client-errors` | POST | 前端错误上报（仅 JSON；字段 `message`/`stack`/`url`/`line`/`col`/`source=client`，长度受限，每 IP 每分钟 30 条） |

### 新增员工 `POST /api/employees`

请求体（JSON，`Content-Type: application/json`）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `employeeName` | 否 | 姓名，最多 50 字符；可不传/传空，存空字符串 `''`（列表显示“—/ID”，日志与删除均兼容空名） |
| `employeeCode` | 否（前端表单必填） | 工号，最多 50 字符。前端新增表单自动预填下一个可用工号并设 `required`（清空或纯空格提交被拦截）；后端未传/`null`/空字符串时在事务内按现有最大可转 int 纯数字工号（1–9 位数字）`+1` 自动生成（当前 11272 → 11273）；传入非空时照旧校验唯一性，重复返回 409 |
| `cardNo` | 否 | 卡号，最多 50 字符；空=无卡。非空必须是纯数字且 0..16777215（24 位，旧控制器上限），超范围或非法返回 400（“卡号超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发”）；重复返回 409 并说明占用者。原因：旧软件 `DownloadCard` 按低 24 位截断后与 `TEmployee.CardNo` 比对，更大的卡号会下发失败“操作的对象不存在” |
| `deptId` | 否 | 部门 ID（`TDeptA.DeptID`）。**未传/`null`/空串** → 按名称查 `TDeptA.DeptName='金恒晟科技'` 得到 DeptID（不硬编码 ID；找不到返回 400）；**显式传 `0`** → 保留未分配；`>0` 必须存在于 `TDeptA`（400） |
| `regDate` | 否 | 登记日期 `YYYY-MM-DD`，默认今天 00:00:00（前端默认填今天） |
| `endDate` | 否 | 有效期至 `YYYY-MM-DD`（存 23:59:59），默认 `regDate + 5 年` 同月同日 23:59:59；登记日期为 2/29 且目标年非闰年时取 2/28。前端默认自动填“登记日期+5年”，修改登记日期且未手动改有效期时自动重算，用户可手动覆盖 |
| `note` | 否 | 备注写入 `Note1`，最多 50 字符 |

成功返回 `201`：`{ ok, employeeId, employeeCode, employeeName, cardNo, deptId, deptName, regDate, endDate, reusedDeletedRow, mode, log }`。若存在旧软件留下的软删除空白行（`Deleted=1 AND EmployeeCode='' AND EmployeeName=''`），会优先复用该行并沿用原 `EmployeeID`，否则自增插入。前端提交成功后刷新人员列表、概览数据与 `next-code`。

取号接口示例：

```bash
curl 'http://127.0.0.1:8099/api/employees/next-code'
# {"ok":true,"nextEmployeeCode":"11273"}
```

### 删除员工 `DELETE /api/employees/:id`

按旧软件语义**软删除**：事务内 `UPDATE TEmployee SET Deleted=1, EmpEnable=0, EmployeeCode='', EmployeeName='', CardNo='', pin='', Birthday=NULL, JobID=0, DeptID=0, [Leave]=0, LeaveDate=NULL, Note1='', Status=NULL, isBlackCard=0, TimeStamp=GETDATE()`，并写入两条 `TLog`（`Event='Employee'` 删除详情、`Event='删除'` 简要记录）。**不做物理删除**（`EmployeeDelete` 触发器会 `ROLLBACK`）。返回删除前姓名/工号/卡号、变更字段与说明文字；不存在返回 404，已删除返回 409。

### 编辑/状态/黑名单/卡片接口

- `PUT /api/employees/:id`：请求体字段 `employeeName`、`employeeCode`、`cardNo`、`deptId`、`jobId`、`sex`（`0` 男 / `1` 女）、`birthday`（`YYYY-MM-DD`，空清空）、`endDate`（`YYYY-MM-DD` 存 `23:59:59`）、`note`（`Note1`）。未提供字段保持不变；无变化时返回 `changed:false` 且不写库。校验：工号最终非空（姓名可为空，空串可保存/清空）、工号/卡号唯一（409）、部门/职位存在（400）、有效期不早于登记日期（400）、已删除员工 409。卡号仅在发生变化时校验：新卡号非空必须为纯数字且 0..16777215（24 位，超范围 400）；与库内原值相同则不校验范围，便于继续编辑历史高卡号员工的其他字段。
- `POST /api/employees/:id/status`：`{ "enabled": true | false }`。停用对应旧软件“注销”：`EmpEnable=0` 写 `TLog Event='注销'`（`取消注销: True -> False`）；启用写 `Event='取消注销'`（`False -> True`）。
- `POST /api/employees/:id/blacklist`：`{ "blacklisted": true | false }`。黑名单来源为 `TEmployee.isBlackCard`（已查证 `Blcklist` 为空表且无引用、`TEmployeeBlack` 不存在、`VEmployee` 直接读取 `TEmployee.isBlackCard`）；写 `TLog Event='黑名单'`。
- `PUT /api/employees/:id/card`：`{ "cardNo": "..." }` 绑定/换卡，始终校验新卡号为纯数字且 0..16777215（24 位，否则 400；超范围提示“卡号超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发”），卡号重复 409（排除本人）；`DELETE /api/employees/:id/card` 解绑；均写 `TLog Event='编辑人员资料'`。
- 部门/职位：`POST /api/departments`、`PUT /api/departments/:id`、`DELETE /api/departments/:id` 与 `/api/jobs` 同构；删除前检查 `TEmployee`（部门还检查 `TUserDept`）引用，仍被引用返回 409；无软删除列，未引用时物理删除并写 `TLog` `Event='部门'/'职位'`。

查询参数：

- `/api/events`：`from`、`to`（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm[:ss]`，也可用 `T` 分隔）、`q`（姓名/工号）、`card`（卡号，部分匹配）、`door`（门 ID）、`eventType`、`page`（1–10000）、`pageSize`（1–200，默认 50）。按 `EventTime DESC, EventID DESC` 倒序。
- `/api/events.csv`：接受与 `/api/events` 相同的筛选参数（忽略分页），按当前筛选结果导出。
- `/api/employees`：`q`（姓名/工号/卡号）、`dept`（部门 ID）、`status`（默认空 = 未删除；`active` / `disabled` / `blacklist` / `deleted` / `all`）、`sort`、`order`、`page`、`pageSize`。
- `/api/cards`：`q`（卡号/持有人/工号）、`dept`（部门 ID）、`status`、`sort`、`order`、`page`、`pageSize`。
- 排序参数（仅 `/api/employees`、`/api/cards`）：`sort` 取页面展示字段的固定白名单，`order` 为 `asc` 或 `desc`（大小写不敏感，默认 `asc`）。不传 `sort` 时保持默认 `EmployeeID ASC`；仅传 `order` 时按该方向对 `EmployeeID` 排序。白名单映射为固定 SQL 列/表达式，绝不拼接未校验字符串；非法 `sort`（含注入串、重复参数）或非法 `order` 返回 `400`。人员可排序列：`employeeCode`、`employeeName`、`cardNo`、`deptName`、`jobName`、`state`、`regDate`、`endDate`；卡片可排序列：`cardNo`、`employeeName`、`employeeCode`、`deptName`、`state`、`endDate`。人员/卡片列表当前没有 CSV 导出接口。
- `/api/alarms`：`from`、`to`、`door`、`alarmType`、`q`（照片文件名/备注）、`page`、`pageSize`。
- `/api/reports/events` / `/api/reports/events.csv`：`groupBy=day|employee|door`（默认 `day`），筛选参数同 `/api/events`；`inCount`=事件类型 11 进门，`outCount`=事件类型 10 出门，`otherCount`=其余。
- `/api/door-times`：`includeDeleted=0|1`（默认仅 `Deleted=0`，当前有效 2 条、已删除 30 条）。

示例：

```bash
curl 'http://127.0.0.1:8099/api/overview'
curl 'http://127.0.0.1:8099/api/events?from=2026-12-15&to=2026-12-15&pageSize=20'
curl -OJ 'http://127.0.0.1:8099/api/events.csv?door=9&eventType=11'
```

## 错误日志（诊断）

- 日志条目字段：`id`（进程内递增）、`time`（ISO UTC，页面按本地时间展示）、`level`（`error`/`warn`）、`source`（`server`/`http`/`db`/`control-download`/`client`/`uncaught`）、`message`（脱敏后最多 2048 字节）、`stack`（脱敏后最多 4096 字节）、`context`（安全 JSON 对象，最多约 8KB，超限标记 `truncated` + `preview`）、`requestId`（可选，取 `X-Request-Id`）。
- 存储：
  - 内存环形缓冲最近 **500 条**（`errorLog.memorySize` 可调），供 `/api/error-logs` 快速查询；服务重启时会从受管文件回载最近 500 条。
  - 按本地日期追加 JSONL 到 `logs/error-YYYY-MM-DD.log`（默认目录 `D:/PI/access-control/logs`，可用 `ACCESS_ERROR_LOG_DIR` 覆盖；目录不存在自动创建）。`*.log` 已在 `.gitignore`，日志不会提交。
  - 保留最近 **10 天**（`errorLog.retentionDays`）；单文件上限 **5MB**（`errorLog.maxFileBytes`），写前检查大小，超限跳过写文件、控制台告警一次并在内存追加一条 `warn`（`operation=file-size-limit`），不影响请求。
  - 文件写入/创建目录/序列化失败全部捕获，不拖垮请求；进程级 `uncaughtException`/`unhandledRejection` 先同步落盘，再按 Node 默认行为重新抛出并非零退出（不吞异常）。
- 脱敏：
  - 递归对象键名与字符串：`password`/`pass`/`pwd`/`passwd`/`AESPassword`/`UserPassWord`/`passwordHash`/`pin`/`Authorization`/`Cookie`/`token`/`secret`/`connectionstring` 等键值替换为 `[REDACTED]`；字符串中 `password=…`、连接串 `Password=…`、`Authorization: Bearer …`、`Cookie: …`、`https://user:pass@…` 同样脱敏。
  - `config.json` 的 `database.password` 通过 `errorLog.addSecret()` 登记，任何消息/堆栈/上下文中出现该字面值都会替换。
  - **不记录请求体**（避免密码进入日志）；`TEmployee.pin`/`Password` 从不读取/记录；批量下发只记录 `cardCount`/`controllerCount`/`successCount`/`failureCount`，不记录整批卡号列表；单张下发失败可按需记录单个 `cardNo`（卡号不算密码）。
- 捕获点与策略：
  - Express 全局错误中间件：记录 `status>=500` 的 `err.message/stack`、`method`、`url`、`status`、`elapsedMs`、`query`（脱敏，不记录 body）。**默认不记录 4xx**（业务校验/参数错误属于预期，避免刷屏）；如需调高诊断级别，可保守开启 `config.json` 的 `errorLog.log4xx=true`（或 `ACCESS_ERROR_LOG_4XX=1`），并按 `log4xxPerMinute`（默认 30 条/分钟）限流；不建议长期开启。
  - `lib/db.js`：`query()` 失败与事务失败记录 `source=db`、`level=error`（事务内 4xx 业务校验错误不记录）；仅记录 SQL 前 200 字符预览，不记录参数值。
  - `lib/control-udp.js` / `lib/control-download.js`：下发失败、超时、应答失败、未启用（503）等记录 `source=control-download`；502/500 为 `error`，校验/404/503 为 `warn`；批量下发单条失败被抑制逐条刷屏，整批完成后仅写一条汇总（数量）。
  - `process.on('uncaughtException'/'unhandledRejection')`：记录 `source=uncaught` 后恢复 Node 默认终止行为。
  - 前端：`window.onerror`、`unhandledrejection`、API 网络错误/5xx 通过 `sendBeacon`（降级为原始 `fetch`，失败不重试、不递归）上报 `POST /api/client-errors`；4xx 不上报。
- 接口：
  - `GET /api/error-logs`：参数 `level`（`error`/`warn`）、`source`、`q`（内存关键字，大小写不敏感，非 SQL 拼接）、`from`/`to`（`YYYY-MM-DD` 按本地日起止，或 ISO 时间）、`page`（默认 1）、`pageSize`（默认 50，上限 200）、`format=json|csv`。返回 `{ total, page, pageSize, totalPages, rows }`，按时间倒序（最新在前）。
  - `GET /api/error-logs/export.csv`（或 `GET /api/error-logs?format=csv`）：按相同筛选导出全部当前内存匹配条目，UTF-8 BOM；以 `= + - @` 等开头的单元格会加 `'` 前缀防 CSV 公式注入，引号/换行按 CSV 转义。
  - `DELETE /api/error-logs` 或 `POST /api/error-logs/clear`：清空内存 + 删除 `logs/` 下全部受管 `error-YYYY-MM-DD.log`；随后向当日文件写一条 `operation=clear` 操作记录（不进入内存，所以清空后查询为空）；页面清空按钮带不可恢复二次确认；非放行方法返回 `405`。
  - `POST /api/client-errors`：仅接受 `application/json`（否则 `415`）；字段白名单 `message`（必填 ≤2048 字节）、`stack`（≤4096 字节）、`url`（≤1024 字节）、`line`/`col`（非负整数）、`source`（仅 `client`）；超限/非法字段返回 `400`；每 IP 每分钟默认 30 条（`errorLog.clientRatePerMinute`），超出返回 `429`；成功返回 `204`。
  - 不提供任意路径读取日志文件；接口只读本应用 `logs/` 目录由模块管理的 `error-*.log`，清空也只删除正则 `^error-\d{4}-\d{2}-\d{2}\.log$` 匹配的受管文件。
- 页面：导航“错误日志”；筛选/分页/展开详情/导出 CSV/清空；“测试前端上报”按钮可验证链路（不会触发页面崩溃）。
- 快速验证（服务重启后）：

```bash
curl -s -X POST 'http://127.0.0.1:8099/api/client-errors' \
  -H 'Content-Type: application/json' \
  -d '{"message":"验证错误 password=secret","stack":"Error: demo","url":"http://127.0.0.1:8099/","line":1,"col":1,"source":"client"}'
curl -s 'http://127.0.0.1:8099/api/error-logs?source=client'
curl -s -D - 'http://127.0.0.1:8099/api/error-logs/export.csv' -o error-logs.csv
curl -s -X DELETE 'http://127.0.0.1:8099/api/error-logs'
```

## 数据下发（需启用老软件 UDP 接口）

仅实现旧软件（`AccessMain.exe`，C/S 单机版）官方“门禁软件控制接口”中的数据下发，**不提供、不暴露开门/关门/锁门/报警等任何控制命令**。接口文档：<http://www.menjin.net/development/>。

### 协议与实现

- 传输：UDP JSON，发送到旧软件监听端口（`Config.ini` 的 `[RUNCONFIG] ServerPort`，标准示例 `8005`）；旧软件把应答发回发送端口 `ServerPort-1`（示例 `8004`）。
- 发送字段：`Cmd`、`ControlID`（`TControl.ControlID`）、`Target`（`TControl.Name`，`ControlID=0` 时为空串）、`UserCode`（`TUser.UserCode`）、`UserID`（`TUser.UserID`）；`DownloadCard` 额外带 `Card`（`TEmployee.CardNo`）。
- 应答示例：`{"UID":"","Cmd":"DownloadCards","Result":-1}`；`Result=-1` 为成功，其它结果/非法 JSON/超时均按失败返回原始应答或错误原因。
- 仅三种命令：

| 命令 | API | 说明 |
| --- | --- | --- |
| `DownloadCards` | `POST /api/download/all-cards` | 下发全部卡到指定控制器（必须具体 `controlId > 0`） |
| `DownloadCard` | `POST /api/download/card` | 下发指定卡；`controlId=0` 表示全部控制器（`Target=""`）；卡号必须在 `TEmployee` 中存在且未删除 |
| `DownloadCard` 批量 | `POST /api/download/cards` | 批量下发指定卡：`cards`（1–50 张，去重）+ `controlIds`（1–10 台正整数，去重，必填且不支持 `0`/空数组）。校验卡号在 `TEmployee` 存在且未删除（否则 `400` 并列出 `missingCards`，不发送任何指令）、控制器存在（否则 `404`）；按“每张卡 × 每台控制器”逐条串行发送 `DownloadCard`，与单条接口共用同一进程内互斥锁，每条独立超时；某条失败不中断后续条目，返回 `200` 汇总 `{ok, total, cardCount, controllerCount, successCount, failureCount, results}` |
| `Update` | `POST /api/download/update` | 更新指定控制器参数（必须具体 `controlId > 0`） |

- 页面“门 / 设备”中每个控制器行提供“下发全部卡”“更新参数”；“全部控制器”按钮按控制器列表**逐台顺序**发送上述已文档化的单控制器命令（不向 `DownloadCards`/`Update` 传未文档化的 `ControlID=0`）；“下发指定卡”表单可选全部控制器或单台控制器。所有操作均有二次确认，明确提示“将向实体控制器下发数据”。
- 页面批量下发区：搜索框按姓名/工号/卡号调用 `GET /api/cards?q=...&pageSize=20` 展示姓名、工号、卡号、状态；停用/黑名单/删除行不可勾选；已选卡片以标签展示并可移除、支持“全选当前结果”；控制器复选框来自 `TControl` 并支持全选（默认全选，上限 10 台）；“批量下发”二次确认列出卡片数量与控制器名称，完成后显示逐条结果（成功/失败、`Result`、旧软件 `Note`/错误、耗时）。未启用 UDP 时按钮保持禁用并沿用顶部启用提示。
- 发送前检测目标端口监听与应答端口占用；未启用返回 `503` 与启用步骤；等待应答超时返回 `502`（默认 `timeoutMs=4000`、`retries=0` 不重试，避免重复下发）；并发下发返回 `409`（进程内互斥锁，一次只发一条）。
- 旧软件未监听/未配置时返回明确错误：`门禁软件控制接口未启用：未检测到 UDP 监听 ...`，并提示在旧软件 `Config.ini` 的 `[RUNCONFIG]` 设置 `ServerPort=8005` 后重启 `AccessMain`。
- 本服务不修改旧软件任何文件（只读解析 `Config.ini` 的 `ServerPort`），不重启 `AccessMain`，不直接连接控制器 IP。

### 启用步骤（需我方/负责人操作旧软件）

1. 备份旧软件 `D:\Program Files\access\智能门禁管理系统\Config.ini`（例如复制为 `Config.ini.bak`）。
2. 在旧软件中修改 `[RUNCONFIG]`，增加或修改 `ServerPort=8005`（如该节已有其它值，按 8005 调整；本服务动态读取，无需重启 Web 服务）。
3. 保存后**重启旧软件 `AccessMain`**（本服务不会执行该操作），使 UDP 监听生效。
4. 检查监听与应答端口：`netstat -ano -p UDP | findstr :8005` 应看到 `AccessMain` 监听，且本机 `8004` 未被占用；访问 `GET /api/download/status` 应显示 `enabled:true`、`listening.targetListening:true`。
5. 在“门 / 设备”页面先确认状态为“UDP 接口已就绪”，再逐项确认下发；建议先在测试控制器/单张卡上验证。

**当前环境实测（2026-12-16）**：`Config.ini` 的 `[RUNCONFIG]` 已有 `ServerPort=8002`（探查时曾观察到 `AccessMain` 监听 `10.10.0.2:8002`）；本服务默认目标为 `127.0.0.1:8002`（未监听），因此状态为“未启用”并返回 503，**未向真实旧软件或控制器发送任何指令**。若按标准 `8005` 启用，请按上面步骤将 `ServerPort` 改为 `8005` 并重启 `AccessMain`；不要把 `control.host` 指向 `10.10.0.2` 除非确认要使用该端口且已完成启用与评估。

### 回滚

1. 停止使用页面下发；如需彻底关闭接口，用备份恢复 `Config.ini`（或删除/恢复 `[RUNCONFIG] ServerPort` 原值），重启 `AccessMain`。
2. `GET /api/download/status` 应恢复 `enabled:false`，此后下发请求返回 `503` 且不会发送 UDP 数据。
3. 回滚只影响控制接口开关，**不会撤回已经写入控制器的数据**；如需恢复控制器内卡/参数，使用旧软件官方“下载卡数据/更新参数”功能按数据库重新下发。
4. 如需移除本功能，可回退本应用代码提交；不会影响数据库与旧软件文件。

### 风险与边界

- 下发会真实写入实体控制器（卡/参数），可能覆盖控制器内既有数据；无登录鉴权的本应用只应监听 `127.0.0.1` 或可信内网。
- 默认不重试、并发互斥，避免重复下发；超时 `502` 时旧软件可能已执行，请先在旧软件/控制器侧确认再重试。
- `TUser` 只读取 `UserID`/`UserCode`/`UserName`，不读取/暴露/记录密码字段；日志不输出账号密码。
- 边界：`DownloadCards`/`Update` 仅支持具体控制器；`ControlID=0` 仅在官方文档明确支持的 `DownloadCard` 中使用。
- 真实设备下发需由负责人按环境复核后执行；本仓库测试全部通过本机模拟 UDP（`18005/18004`）完成，未向真实生产 UDP `8002` 发送测试指令。

### 测试

```bash
npm test
```

测试在临时配置中绑定本机 `18005/18004` 模拟旧软件，验证三种命令 JSON 字段、`Result=-1` 成功、失败/超时/重试、503 未启用、400/404/405 校验、并发锁与状态接口；并覆盖批量接口（多卡 × 多控制器调用次数与 `DownloadCard` 字段、去重、成功/失败混合、单条超时后续继续、并发锁、不存在/重复/超限/非法 `controlIds`、未知控制器、405 非放行）；不触碰真实 `8004/8005/8002`，不修改真实员工、`config.json` 或 `Config.ini`（需要本地 `config.json` 提供只读数据库连接）。`test/error-log.test.js` 使用临时日志目录覆盖脱敏、环形缓冲、截断、保留/单文件上限、查询筛选分页、CSV 注入转义、清空、client-errors 字段/限流、500 中间件捕获及进程异常 exit 1，不写入真实 `logs/`。

## 只读保护与写库边界

1. **SQL 白名单封装**：`lib/db.js` 的 `query()` 在发送前调用 `assertReadOnly()`：
   - 必须以 `SELECT` 开头；
   - 拒绝多语句（`;`）与 SQL 注释（`--`、`/* */`）；
   - 拒绝包含写/管理关键字的语句：`insert`、`update`、`delete`、`drop`、`exec`、`execute`、`alter`、`create`、`truncate`、`merge`、`grant`、`revoke`、`deny`、`into`、`backup`、`restore`、`shutdown`、`kill`、`bulk`、`dbcc`、`waitfor`、`openrowset`、`opendatasource`、`openquery`、`writetext`、`updatetext`、`readtext` 以及 `sp_`/`xp_` 前缀过程。
2. **白名单写接口**：HTTP 层仅放行人员/卡片/部门/职位维护与门禁数据下发路由（`POST/PUT/DELETE` 白名单见 `server.js` 的 `WRITE_ROUTES` 与 `/api/health` 的 `writeEndpoints`），其它非 GET/HEAD 方法返回 `405`；写 SQL 集中在 `lib/employee-write.js`、`lib/dict-write.js`，均为固定参数化语句，不接受任意 SQL。数据下发仅允许 `POST /api/download/all-cards`、`/api/download/card`、`/api/download/cards`、`/api/download/update`，内部命令白名单固定为 `DownloadCards`/`DownloadCard`/`Update`。
3. **参数化查询**：所有用户输入通过 `request.input()` 绑定，不拼接进 SQL 文本（分页的 `TOP` 数字经严格整数校验后插值）。
4. **不碰现有软件与设备**：不写 `D:\Program Files\access\` 下任何文件/配置（仅只读解析 `Config.ini` 的 `[RUNCONFIG] ServerPort`），不启动/停止/重启其服务；不直接连接门禁控制器 IP；数据下发仅经旧软件官方 UDP 接口，且只有 `DownloadCards`/`DownloadCard`/`Update` 三种数据命令，无开门等控制。批量接口 `POST /api/download/cards` 仅做 `TEmployee`/`TControl`/`TUser` 只读查询，不写库；所有卡号与参数化查询绑定，不拼接用户输入。
5. **凭据保护**：数据库连接配置只保存在本地 `config.json`（gitignored）；启动日志只输出地址、端口、库名，操作日志只记录动作与员工字段，不输出账号/密码；`TUser` 仅查询 `UserID`/`UserCode`/`UserName`，不读取/输出 `UserPassWord`；500 错误默认返回通用提示，写接口显式校验错误返回具体原因（如工号/卡号重复、SQL 错误信息）。
6. **权限与风险提示**：
   - 本应用**没有登录鉴权**，只应监听 `127.0.0.1` 或可信内网；任何能访问该端口的人都可以新增/编辑/删除人员，修改部门/职位。
   - 应用沿用 `sa` 账号；若运维允许，建议为查询单独建只读账号，写库接口使用最小权限账号（`TEmployee`/`TDeptA`/`TJob`/`TLog` 所需 SELECT/INSERT/UPDATE/DELETE）。
   - 删除是软删除：记录保留在 `TEmployee`（`Deleted=1`，工号/姓名/卡号等清空）并写入 `TLog`；旧软件下次“下载人员”时可能重新触发设备同步，**本应用不直接操作设备、不调用旧软件**。部门/职位未引用时物理删除。
   - 数据下发需手动触发并经二次确认，会真实写入实体控制器；未启用 `ServerPort` 时返回 `503` 且不会发送任何 UDP 数据。
   - 写库前请先备份，见下节。

## 备份与恢复

写库前使用 `sa` 执行完整备份。**v4 新增员工默认值/校验改动写测试前已备份为 `D:\PI\backup\axdata-before-v4-20261216.bak`（269,238,784 字节，`RESTORE VERIFYONLY` 通过）**；v3 写测试前已生成 `D:\PI\backup\axdata-before-v3-20261216.bak`（268,911,104 字节，`RESTORE VERIFYONLY` 通过）；v2 人员写测试前备份为 `D:\PI\backup\axdata-before-emp-write-20261215.bak`（268,386,816 字节）：

```sql
BACKUP DATABASE AXData TO DISK = 'D:\PI\backup\axdata-before-v3-<日期>.bak' WITH INIT;
RESTORE VERIFYONLY FROM DISK = 'D:\PI\backup\axdata-before-v3-<日期>.bak';
```

恢复（会覆盖生产库，需先停止旧门禁软件并确认无人使用，谨慎操作）：

```sql
ALTER DATABASE AXData SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
RESTORE DATABASE AXData FROM DISK = 'D:\PI\backup\axdata-before-v3-<日期>.bak' WITH REPLACE;
ALTER DATABASE AXData SET MULTI_USER;
```

## 已知限制

- **自动工号范围**：按现有最大可安全转 SQL `int` 的纯数字工号（1–9 位数字）`+1` 生成，避免库内 10 位纯数字串（如 `2323323232`）触发 `CAST AS int` 溢出；当前库 `11272` → `11273`。手动填写的工号仍允许任意 ≤50 字符并做唯一性校验。v4 写测试前后 `TEmployee` 真实未删除人员保持 891 行不变；因测试前库内没有可复用的软删空白行（软删除不物理删行，`EmployeeDelete` 触发器阻止 DELETE），测试/页面验证后留下 2 行空白软删除测试行（EmployeeID 892、893），后续新增员工会按既有语义优先复用。

- **无登录鉴权**：默认仅监听 `127.0.0.1`，供本机使用；不要直接暴露到不可信网络。所有写接口同样无鉴权。
- **不支持批量导入；数据下发仅三种命令**：支持单条人员新增/编辑/软删除/启停/黑名单/卡片变更与部门、职位维护；数据下发仅经旧软件官方 UDP 接口的 `DownloadCards`/`DownloadCard`/`Update`，不直接连接控制器，不提供开门/关门/锁门/报警等控制，且需旧软件启用 `Config.ini` 的 `[RUNCONFIG] ServerPort`。批量下发最多 50 张卡 × 10 台控制器（逐条串行，单条超时沿用 `control.timeoutMs`）；不提供批量导入人员。
- **真实设备下发未实测**：当前真实环境 `Config.ini` 为 `ServerPort=8002`、`config.json control.host=10.10.0.2`（真实生产 UDP `8002`，本任务未向其发送任何测试包）；所有下发逻辑（含批量）通过本机模拟 UDP `18005/18004` 验证，真实控制器下发由负责人复核后执行。
- **删除后会留下空白软删行**：与旧软件一致，`Deleted=1` 行保留在 `TEmployee`，新增时可复用；`EmployeeDelete` 触发器禁止物理删除。
- **部门/职位无软删除列**：`TDeptA`、`TJob` 实际表结构只有名称/编码/备注等列，没有 `Deleted`；实现为引用检查后的物理删除（被员工引用返回 409），不做伪造软删。
- **黑名单来源**：使用 `TEmployee.isBlackCard`；`Blcklist` 表为 0 行且无业务视图/过程引用，`TEmployeeBlack` 表不存在；`ACSBlacklist` 为空表。
- **照片文件缺失**：数据库 `TEvent.PhotoFileName` 有值、`TEmployee.Photo` 为 NULL，但 `智能门禁管理系统/EventPhoto` 目录为空，界面仅显示照片文件名/路径，不显示缩略图。
- **无独立卡片表**：卡片列表由 `TEmployee.CardNo` 展示（一人一卡）；卡号唯一性由应用在事务内校验，数据库无唯一约束。
- **节假日表为空**：`THoliday` 存在 8 列但当前 0 行；页面按表结构只读展示空表。
- **报警记录类型**：`TAlarm` 当前 51,474 行全部 `AlarmType=59`（`TEventType` 中为“出门按钮打开”，`Alarm=1`）；页面按 `TEventType` 联表显示类型名。
- **门开放时段**：`TDoorTime` 32 行中有效（`Deleted=0`）2 行、已删除 30 行；`FrmTime/ToTime` 日期为 1899-12-30，仅时间部分有意义。
- **在线状态非实时**：`TControl.Online` 是门禁软件写入的数据库字段（最后更新 2026-05-22），并非实时设备探测。
- **历史门与未匹配人员**：旧事件中的 DoorID 1–6 不在 `TDoor` 中，显示为 `门#N`；`EmployeeID=0` 的事件显示“未匹配”。
- **导出上限**：CSV 单次最多 50000 条/组，超出时响应头 `X-Export-Truncated: true`，界面会提示已截断。
- **分页方式**：SQL Server 2000 无 `OFFSET/FETCH`，使用 `TOP` 子查询；页码很大时查询会变慢，`page` 上限 10000。报表分组查询会按筛选范围扫描 `TEvent`，默认界面仅查最近 7 天。
- **模糊搜索性能**：姓名/卡号使用 `LIKE '%…%'`，在 60 万行事件表上实测约 0.4–0.6 秒（时间/门/事件类型筛选走索引，约 20–30 ms）。
- **时间显示**：按库内本地时间原样显示，不做时区转换；统计“今日”按服务器本地日期计算。
- **数据实时变化**：现有门禁软件持续写入 `TEvent`/`TAlarm`，行数与统计值随查询时刻变化。
- **仅支持 SQL Server 2000 兼容语法**：未适配 SQL Server 2005+ 的 `sys.*` 视图或 `OFFSET` 语法（尽管基础查询多数仍可运行）。
