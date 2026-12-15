# 门禁数据查询与人员管理

一个对接现有门禁软件数据库（SQL Server 2000，库 `AXData`）的 Web 查询应用。用于查询人员、卡片、门/控制器、进出记录并导出 CSV，并支持**人员新增 / 删除**（写 `TEmployee`、`TLog`）。

- 不修改现有门禁软件（`D:\Program Files\access\`）的任何文件、配置或服务，不连接/修改门禁设备。
- 除 `POST /api/employees`、`DELETE /api/employees/:id` 两条白名单写接口外，所有查询仍只允许 SELECT；写操作全部参数化且写在事务中。
- 删除采用与旧软件一致的**软删除**（`Deleted=1`、`EmpEnable=0`，清空工号/姓名/卡号并写 `TLog`）；`TEmployee` 上有 `EmployeeDelete` DELETE 触发器会 `ROLLBACK`，不存在物理删除。
- 无 CDN 依赖，前端静态资源全部本地提供，可离线使用。

数据库结构说明见 [`docs/SCHEMA.md`](docs/SCHEMA.md)。

## 功能

| 页面 | 内容 |
| --- | --- |
| 概览 | 人员数（正常/停用/删除）、卡片数、今日进出条数、最新事件时间、在线控制器数（库内 `Online` 字段）、门数量；最近 10 条进出记录 |
| 进出记录 | 按时间范围、人员姓名/工号、卡号、门、事件类型筛选；倒序分页；照片列显示库内 `PhotoFileName`（文件缺失时仅列文件名）；按当前筛选导出 CSV |
| 人员 | 按姓名/工号/卡号、部门、状态搜索分页；显示工号、姓名、卡号、部门、状态、登记日期、有效期；支持新增员工（工号留空自动生成、卡号唯一性校验）、每行删除（确认框显示姓名/工号/卡号） |
| 卡片 | 卡号、持有人、工号、部门、状态、有效期；支持关键字与状态筛选（库内无独立卡表，卡片来自 `TEmployee.CardNo`） |
| 门 / 设备 | 门列表（名称、所属控制器、IP:端口、启用、在线标志）与控制器列表（序列号、类型、IP:端口、启用、在线、最后更新时间） |

## 技术栈

- Node.js（实测 v26.15，要求 >= 18）
- Express 4（静态页面 + JSON API）
- `mssql` 11 / tedious（`encrypt:false`、`trustServerCertificate:true`、`tdsVersion:"7_1"`）
- 纯前端 HTML/CSS/JS（`public/`，无框架、无 CDN）

## 目录结构

```text
.
├── package.json
├── server.js             # Express 服务与查询 API + 人员新增/删除路由
├── lib/db.js             # 配置加载、连接池、只读 query() 封装、事务封装
├── lib/employee-write.js # 人员新增/删除白名单参数化 SQL（TEmployee/TLog）
├── public/
│   ├── index.html        # 中文界面
│   ├── styles.css        # 深色主题样式
│   └── app.js            # 页面逻辑（fetch API、筛选、分页、导出）
├── config.example.json   # 配置模板（不含真实密码）
├── config.json           # 本地真实配置（已 .gitignore，不提交）
├── docs/SCHEMA.md        # AXData 表结构说明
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

除下表两条白名单写接口（`POST` / `DELETE`）外，其余非 GET/HEAD 方法返回 `405`；响应均带 `Cache-Control: no-store`。

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `GET /api/health` | GET | 数据库连通性检查（`readonly:false`、`readOnlyQuery:true`、`writeEndpoints`） |
| `GET /api/overview` | GET | 概览统计（人员总数为未删除数，另列已删除数） |
| `GET /api/meta` | GET | 筛选项：部门、门（含历史门）、实际出现过的事件类型 |
| `GET /api/events` | GET | 进出记录分页查询 |
| `GET /api/events.csv` | GET | 按当前筛选导出 CSV（UTF-8 BOM，上限 50000 行，响应头 `X-Export-Rows` / `X-Export-Truncated`） |
| `GET /api/employees` | GET | 人员分页查询（默认 `Deleted=0`，`status=deleted/all` 可查软删除行） |
| `GET /api/cards` | GET | 卡片分页查询 |
| `GET /api/doors` | GET | 门与控制器列表 |
| `POST /api/employees` | POST | 新增员工（JSON，写入 `TEmployee` + `TLog`），返回新建 `EmployeeID` |
| `DELETE /api/employees/:id` | DELETE | 软删除员工（按旧软件语义置 `Deleted=1`/`EmpEnable=0`、清空工号/姓名/卡号 + 写 2 条 `TLog`） |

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

按旧软件语义**软删除**：事务内 `UPDATE TEmployee SET Deleted=1, EmpEnable=0, EmployeeCode='', EmployeeName='', CardNo='', pin='', Birthday=NULL, JobID=0, DeptID=0, [Leave]=0, LeaveDate=NULL, Note1='', Status=NULL, TimeStamp=GETDATE()`，并写入两条 `TLog`（`Event='Employee'` 删除详情、`Event='删除'` 简要记录）。**不做物理删除**（`EmployeeDelete` 触发器会 `ROLLBACK`）。返回删除前姓名/工号/卡号、变更字段与说明文字；不存在返回 404，已删除返回 409。

查询参数：

- `/api/events`：`from`、`to`（`YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm[:ss]`，也可用 `T` 分隔）、`q`（姓名/工号）、`card`（卡号，部分匹配）、`door`（门 ID）、`eventType`、`page`（1–10000）、`pageSize`（1–200，默认 50）。按 `EventTime DESC, EventID DESC` 倒序。
- `/api/events.csv`：接受与 `/api/events` 相同的筛选参数（忽略分页），按当前筛选结果导出。
- `/api/employees`：`q`（姓名/工号/卡号）、`dept`（部门 ID）、`status`（默认空 = 未删除；`active` / `disabled` / `blacklist` / `deleted` / `all`）、`page`、`pageSize`。
- `/api/cards`：`q`（卡号/持有人/工号）、`status`、`page`、`pageSize`。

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
2. **仅两条写接口**：HTTP 层仅放行 `POST /api/employees` 与 `DELETE /api/employees/:id`，其它非 GET/HEAD 方法返回 `405`；写 SQL 全部集中在 `lib/employee-write.js`，为固定参数化语句，不接受任意 SQL。
3. **参数化查询**：所有用户输入通过 `request.input()` 绑定，不拼接进 SQL 文本（分页的 `TOP` 数字经严格整数校验后插值）。
4. **不碰现有软件与设备**：不读写 `D:\Program Files\access\` 下任何文件/配置，不启动/停止其服务；不连接门禁控制器，不向设备下发权限/卡片。
5. **凭据保护**：数据库连接配置只保存在本地 `config.json`（gitignored）；启动日志只输出地址、端口、库名，操作日志只记录动作与员工字段，不输出账号/密码；500 错误默认返回通用提示，写接口显式校验错误返回具体原因（如工号/卡号重复、SQL 错误信息）。
6. **权限与风险提示**：
   - 本应用**没有登录鉴权**，只应监听 `127.0.0.1` 或可信内网；任何能访问该端口的人都可以新增/删除人员。
   - 应用沿用 `sa` 账号；若运维允许，建议为查询单独建只读账号，写库接口使用最小权限账号（仅 `TEmployee`/`TLog` 的 INSERT/UPDATE 及所需 SELECT）。
   - 删除是软删除：记录保留在 `TEmployee`（`Deleted=1`，工号/姓名/卡号清空）并写入 `TLog`；旧软件下次“下载人员”时可能重新触发设备同步，**本应用不操作设备、不调用旧软件**。
   - 写库前请先备份，见下节。

## 备份与恢复

写库前使用 `sa` 执行完整备份（本次已生成 `D:\PI\backup\axdata-before-emp-write-20261215.bak`，268,386,816 字节，`RESTORE VERIFYONLY` 通过）：

```sql
BACKUP DATABASE AXData TO DISK = 'D:\PI\backup\axdata-before-emp-write-<日期>.bak' WITH INIT;
RESTORE VERIFYONLY FROM DISK = 'D:\PI\backup\axdata-before-emp-write-<日期>.bak';
```

恢复（会覆盖生产库，需先停止旧门禁软件并确认无人使用，谨慎操作）：

```sql
ALTER DATABASE AXData SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
RESTORE DATABASE AXData FROM DISK = 'D:\PI\backup\axdata-before-emp-write-<日期>.bak' WITH REPLACE;
ALTER DATABASE AXData SET MULTI_USER;
```

## 已知限制

- **无登录鉴权**：默认仅监听 `127.0.0.1`，供本机使用；不要直接暴露到不可信网络。新增/删除接口同样无鉴权。
- **不支持批量导入、不支持修改员工、不改设备**：仅支持单条新增与软删除。
- **删除后会留下空白软删行**：与旧软件一致，`Deleted=1` 行保留在 `TEmployee`，新增时可复用；`EmployeeDelete` 触发器禁止物理删除。
- **照片文件缺失**：数据库 `TEvent.PhotoFileName` 有值、`TEmployee.Photo` 为 NULL，但 `智能门禁管理系统/EventPhoto` 目录为空，界面仅显示照片文件名/路径，不显示缩略图。
- **无独立卡片表**：卡片列表由 `TEmployee.CardNo` 去重展示（一人一卡）；黑名单/删除卡表当前为空。
- **在线状态非实时**：`TControl.Online` 是门禁软件写入的数据库字段（最后更新 2026-05-22），并非实时设备探测。
- **历史门与未匹配人员**：旧事件中的 DoorID 1–6 不在 `TDoor` 中，显示为 `门#N`；`EmployeeID=0` 的事件显示“未匹配”。
- **导出上限**：CSV 单次最多 50000 条，超出时响应头 `X-Export-Truncated: true`，界面会提示已截断。
- **分页方式**：SQL Server 2000 无 `OFFSET/FETCH`，使用 `TOP` 子查询；页码很大时查询会变慢，`page` 上限 10000。
- **模糊搜索性能**：姓名/卡号使用 `LIKE '%…%'`，在 60 万行事件表上实测约 0.4–0.6 秒（时间/门/事件类型筛选走索引，约 20–30 ms）。
- **时间显示**：按库内本地时间原样显示，不做时区转换；统计“今日”按服务器本地日期计算。
- **数据实时变化**：现有门禁软件持续写入 `TEvent`，行数与统计值随查询时刻变化。
- **仅支持 SQL Server 2000 兼容语法**：未适配 SQL Server 2005+ 的 `sys.*` 视图或 `OFFSET` 语法（尽管基础查询多数仍可运行）。
