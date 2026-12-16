# 门禁数据查询与人员管理

一个对接现有门禁软件数据库（SQL Server 2000，库 `AXData`）的 Web 数据查询与维护应用。用于查询人员、卡片、门/控制器、进出记录、报警、权限组、开放时段/节假日与报表统计并导出 CSV，并支持**人员新增/编辑/软删除、停用/启用、黑名单、卡片绑定/换卡/解绑，以及部门/职位维护**（写 `TEmployee`、`TDeptA`、`TJob`、`TLog`）。

- 不修改现有门禁软件（`D:\Program Files\access\`）的任何文件、配置或服务，不连接/修改门禁设备，不做设备下发，不调用旧软件。
- 写接口全部白名单化（人员/卡片/部门/职位），写操作全部参数化且写在单个事务中并写 `TLog`；其余查询层仍只允许单条 SELECT，非白名单方法返回 `405`。
- 删除人员采用与旧软件一致的**软删除**（`Deleted=1`、`EmpEnable=0`、`isBlackCard=0`，清空工号/姓名/卡号等并写 `TLog`）；`TEmployee` 上有 `EmployeeDelete` DELETE 触发器会 `ROLLBACK`，不存在物理删除。
- 部门/职位字典表（`TDeptA`/`TJob`）经查证**没有软删除列**：仅允许在未被员工/用户引用时物理删除（引用中返回 `409`），并写 `TLog`。
- 无 CDN 依赖，前端静态资源全部本地提供，可离线使用。

数据库结构、字段语义与写库边界见 [`docs/SCHEMA.md`](docs/SCHEMA.md)，新接口明细见 [`docs/HTTP_API.md`](docs/HTTP_API.md)。

## 功能

| 页面 | 内容 |
| --- | --- |
| 概览 | 人员数（正常/停用/删除）、卡片数、今日进出条数、最新事件时间、在线控制器数（库内 `Online` 字段）、门数量；最近 10 条进出记录 |
| 进出记录 | 按时间范围、人员姓名/工号、卡号、门、事件类型筛选；倒序分页；照片列显示库内 `PhotoFileName`（文件缺失时仅列文件名）；按当前筛选导出 CSV |
| 人员 | 按姓名/工号/卡号、部门、状态搜索分页；显示工号、姓名、卡号、部门、职位、状态、登记日期、有效期；支持新增（工号留空自动生成、卡号唯一性校验）、每行**编辑**（姓名/工号/卡号/部门/职位/性别/出生日期/有效期/备注）、**停用/启用**（`EmpEnable`）、**移入/移出黑名单**（`TEmployee.isBlackCard`）、软删除（确认框显示姓名/工号/卡号） |
| 卡片 | 卡号、持有人、工号、部门、状态、有效期；支持关键字/部门/状态筛选；每行支持**换卡/绑卡**与**解绑**（即修改 `TEmployee.CardNo`，重复 409） |
| 报表 | 进出记录按时间范围/人员/卡号/门/事件类型筛选，支持**每日/每人/每门**汇总（记录数、进门/出门/其他、涉及人员/门数、最早/最晚时间），分页并可导出 CSV |
| 报警 | 只读查询 `TAlarm`（时间范围/门/报警类型/关键字筛选 + 分页），报警类型名来自 `TEventType` |
| 权限组 | 只读展示 `TACCESS` 与 `TAccessItems`（权限组关联的门/控制器） |
| 时段 / 节假日 | 只读展示 `TDoorTime`（可勾选显示 `Deleted=1` 的 30 条历史时段）与 `THoliday`（当前 0 行） |
| 部门 / 职位 | 维护 `TDeptA`/`TJob`：新增、改名/编码/备注、删除（被引用返回 409；未引用物理删除并写 `TLog`） |
| 门 / 设备 | 门列表（名称、所属控制器、IP:端口、启用、在线、反潜、最后更新）与控制器列表（序列号、类型、IP:端口、启用、在线、最后更新时间） |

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

也可用环境变量 `ACCESS_CONFIG` 指定其它配置文件路径。

## API

除下表白名单写接口（人员/卡片/部门/职位）外，其余非 GET/HEAD 方法返回 `405`；响应均带 `Cache-Control: no-store`。新接口字段与错误码明细见 [`docs/HTTP_API.md`](docs/HTTP_API.md)。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `GET /api/health` | GET | 数据库连通性检查（`readonly:false`、`readOnlyQuery:true`、`writeEndpoints` 白名单列表） |
| `GET /api/overview` | GET | 概览统计（人员总数为未删除数，另列已删除数） |
| `GET /api/meta` | GET | 筛选项：部门、职位、门（含历史门）、事件类型、报警类型 |
| `GET /api/events` | GET | 进出记录分页查询 |
| `GET /api/events.csv` | GET | 按当前筛选导出 CSV（UTF-8 BOM，上限 50000 行，响应头 `X-Export-Rows` / `X-Export-Truncated`） |
| `GET /api/employees` | GET | 人员分页查询（默认 `Deleted=0`，`status=deleted/all` 可查软删除行；含职位/性别/生日/启用/黑名单标记） |
| `GET /api/cards` | GET | 卡片分页查询（支持 `q`/`dept`/`status`） |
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
| `PUT /api/employees/:id/card` | PUT | 绑定/换卡（`{cardNo}`，重复 409），写 `TLog` `Event=编辑人员资料` |
| `DELETE /api/employees/:id/card` | DELETE | 解绑卡片（清空 `CardNo`），写 `TLog` `Event=编辑人员资料` |
| `DELETE /api/employees/:id` | DELETE | 软删除员工（按旧软件语义置 `Deleted=1`/`EmpEnable=0`/`isBlackCard=0`、清空工号/姓名/卡号 + 写 2 条 `TLog`） |
| `POST/PUT/DELETE /api/departments[/:id]` | 写 | 部门新增/改名/删除（TDeptA 无软删除列；被引用返回 409，未引用物理删除并写 `TLog`） |
| `POST/PUT/DELETE /api/jobs[/:id]` | 写 | 职位新增/改名/删除（TJob 无软删除列；被引用返回 409，未引用物理删除并写 `TLog`） |

### 新增员工 `POST /api/employees`

请求体（JSON，`Content-Type: application/json`）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `employeeName` | 是 | 姓名，最多 50 字符 |
| `employeeCode` | 否 | 工号，最多 50 字符；留空按现有最大纯数字工号 +1 自动生成；与现有工号重复返回 409 |
| `cardNo` | 否 | 卡号，最多 50 字符；重复返回 409 并说明占用者 |
| `deptId` | 否 | 部门 ID（`TDeptA.DeptID`），默认 0（未分配）；不存在返回 400 |
| `regDate` | 否 | 登记日期 `YYYY-MM-DD`，默认今天 00:00:00 |
| `endDate` | 否 | 有效期至 `YYYY-MM-DD`（存 23:59:59），默认 `regDate + 10 年 - 3 天` |
| `note` | 否 | 备注写入 `Note1`，最多 50 字符 |

成功返回 `201`：`{ ok, employeeId, employeeCode, employeeName, cardNo, deptId, regDate, endDate, reusedDeletedRow, mode, log }`。若存在旧软件留下的软删除空白行（`Deleted=1 AND EmployeeCode='' AND EmployeeName=''`），会优先复用该行并沿用原 `EmployeeID`，否则自增插入。

### 删除员工 `DELETE /api/employees/:id`

按旧软件语义**软删除**：事务内 `UPDATE TEmployee SET Deleted=1, EmpEnable=0, EmployeeCode='', EmployeeName='', CardNo='', pin='', Birthday=NULL, JobID=0, DeptID=0, [Leave]=0, LeaveDate=NULL, Note1='', Status=NULL, isBlackCard=0, TimeStamp=GETDATE()`，并写入两条 `TLog`（`Event='Employee'` 删除详情、`Event='删除'` 简要记录）。**不做物理删除**（`EmployeeDelete` 触发器会 `ROLLBACK`）。返回删除前姓名/工号/卡号、变更字段与说明文字；不存在返回 404，已删除返回 409。

### 编辑/状态/黑名单/卡片接口

- `PUT /api/employees/:id`：请求体字段 `employeeName`、`employeeCode`、`cardNo`、`deptId`、`jobId`、`sex`（`0` 男 / `1` 女）、`birthday`（`YYYY-MM-DD`，空清空）、`endDate`（`YYYY-MM-DD` 存 `23:59:59`）、`note`（`Note1`）。未提供字段保持不变；无变化时返回 `changed:false` 且不写库。校验：姓名/工号最终非空、工号/卡号唯一（409）、部门/职位存在（400）、有效期不早于登记日期（400）、已删除员工 409。
- `POST /api/employees/:id/status`：`{ "enabled": true | false }`。停用对应旧软件“注销”：`EmpEnable=0` 写 `TLog Event='注销'`（`取消注销: True -> False`）；启用写 `Event='取消注销'`（`False -> True`）。
- `POST /api/employees/:id/blacklist`：`{ "blacklisted": true | false }`。黑名单来源为 `TEmployee.isBlackCard`（已查证 `Blcklist` 为空表且无引用、`TEmployeeBlack` 不存在、`VEmployee` 直接读取 `TEmployee.isBlackCard`）；写 `TLog Event='黑名单'`。
- `PUT /api/employees/:id/card`：`{ "cardNo": "..." }` 绑定/换卡，卡号重复 409（排除本人）；`DELETE /api/employees/:id/card` 解绑；均写 `TLog Event='编辑人员资料'`。
- 部门/职位：`POST /api/departments`、`PUT /api/departments/:id`、`DELETE /api/departments/:id` 与 `/api/jobs` 同构；删除前检查 `TEmployee`（部门还检查 `TUserDept`）引用，仍被引用返回 409；无软删除列，未引用时物理删除并写 `TLog` `Event='部门'/'职位'`。

查询参数：

- `/api/events`：`from`、`to`（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm[:ss]`，也可用 `T` 分隔）、`q`（姓名/工号）、`card`（卡号，部分匹配）、`door`（门 ID）、`eventType`、`page`（1–10000）、`pageSize`（1–200，默认 50）。按 `EventTime DESC, EventID DESC` 倒序。
- `/api/events.csv`：接受与 `/api/events` 相同的筛选参数（忽略分页），按当前筛选结果导出。
- `/api/employees`：`q`（姓名/工号/卡号）、`dept`（部门 ID）、`status`（默认空 = 未删除；`active` / `disabled` / `blacklist` / `deleted` / `all`）、`page`、`pageSize`。
- `/api/cards`：`q`（卡号/持有人/工号）、`dept`（部门 ID）、`status`、`page`、`pageSize`。
- `/api/alarms`：`from`、`to`、`door`、`alarmType`、`q`（照片文件名/备注）、`page`、`pageSize`。
- `/api/reports/events` / `/api/reports/events.csv`：`groupBy=day|employee|door`（默认 `day`），筛选参数同 `/api/events`；`inCount`=事件类型 11 进门，`outCount`=事件类型 10 出门，`otherCount`=其余。
- `/api/door-times`：`includeDeleted=0|1`（默认仅 `Deleted=0`，当前有效 2 条、已删除 30 条）。

示例：

```bash
curl 'http://127.0.0.1:8099/api/overview'
curl 'http://127.0.0.1:8099/api/events?from=2026-12-15&to=2026-12-15&pageSize=20'
curl -OJ 'http://127.0.0.1:8099/api/events.csv?door=9&eventType=11'
```

## 只读保护与写库边界

1. **SQL 白名单封装**：`lib/db.js` 的 `query()` 在发送前调用 `assertReadOnly()`：
   - 必须以 `SELECT` 开头；
   - 拒绝多语句（`;`）与 SQL 注释（`--`、`/* */`）；
   - 拒绝包含写/管理关键字的语句：`insert`、`update`、`delete`、`drop`、`exec`、`execute`、`alter`、`create`、`truncate`、`merge`、`grant`、`revoke`、`deny`、`into`、`backup`、`restore`、`shutdown`、`kill`、`bulk`、`dbcc`、`waitfor`、`openrowset`、`opendatasource`、`openquery`、`writetext`、`updatetext`、`readtext` 以及 `sp_`/`xp_` 前缀过程。
2. **白名单写接口**：HTTP 层仅放行人员/卡片/部门/职位维护路由（`POST/PUT/DELETE` 白名单见 `server.js` 的 `WRITE_ROUTES` 与 `/api/health` 的 `writeEndpoints`），其它非 GET/HEAD 方法返回 `405`；写 SQL 集中在 `lib/employee-write.js`、`lib/dict-write.js`，均为固定参数化语句，不接受任意 SQL。
3. **参数化查询**：所有用户输入通过 `request.input()` 绑定，不拼接进 SQL 文本（分页的 `TOP` 数字经严格整数校验后插值）。
4. **不碰现有软件与设备**：不读写 `D:\Program Files\access\` 下任何文件/配置，不启动/停止其服务；不连接门禁控制器，不向设备下发权限/卡片。
5. **凭据保护**：数据库连接配置只保存在本地 `config.json`（gitignored）；启动日志只输出地址、端口、库名，操作日志只记录动作与员工字段，不输出账号/密码；500 错误默认返回通用提示，写接口显式校验错误返回具体原因（如工号/卡号重复、SQL 错误信息）。
6. **权限与风险提示**：
   - 本应用**没有登录鉴权**，只应监听 `127.0.0.1` 或可信内网；任何能访问该端口的人都可以新增/编辑/删除人员，修改部门/职位。
   - 应用沿用 `sa` 账号；若运维允许，建议为查询单独建只读账号，写库接口使用最小权限账号（`TEmployee`/`TDeptA`/`TJob`/`TLog` 所需 SELECT/INSERT/UPDATE/DELETE）。
   - 删除是软删除：记录保留在 `TEmployee`（`Deleted=1`，工号/姓名/卡号等清空）并写入 `TLog`；旧软件下次“下载人员”时可能重新触发设备同步，**本应用不操作设备、不调用旧软件**。部门/职位未引用时物理删除。
   - 写库前请先备份，见下节。

## 备份与恢复

写库前使用 `sa` 执行完整备份。v3 写测试前已生成 `D:\PI\backup\axdata-before-v3-20261216.bak`（268,911,104 字节，`RESTORE VERIFYONLY` 通过）；v2 人员写测试前备份为 `D:\PI\backup\axdata-before-emp-write-20261215.bak`（268,386,816 字节）：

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

- **无登录鉴权**：默认仅监听 `127.0.0.1`，供本机使用；不要直接暴露到不可信网络。所有写接口同样无鉴权。
- **不支持批量导入、不改设备**：仅支持单条人员新增/编辑/软删除/启停/黑名单/卡片变更与部门、职位维护；不连接控制器、不做设备下发。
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
