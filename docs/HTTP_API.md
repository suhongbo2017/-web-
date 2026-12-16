# HTTP API 说明（v3 数据维护增量）

> 服务默认监听 `http://127.0.0.1:8099`。所有接口无登录鉴权，仅建议本机或可信内网使用。
> 所有响应带 `Cache-Control: no-store`；JSON 错误统一为 `{ "error": "中文说明" }`。
> 数据库为 SQL Server 2000 `AXData`；写操作固定 SQL、全部参数化、在单个事务中执行并写 `TLog`。

## 方法白名单与错误码

- 读接口：`GET` / `HEAD`。
- 写接口白名单（除此之外任何非 GET/HEAD 方法一律 `405`）：
  - `POST /api/employees`
  - `PUT /api/employees/:id`
  - `DELETE /api/employees/:id`
  - `POST /api/employees/:id/status`
  - `POST /api/employees/:id/blacklist`
  - `PUT /api/employees/:id/card`
  - `DELETE /api/employees/:id/card`
  - `POST /api/departments`
  - `PUT /api/departments/:id`
  - `DELETE /api/departments/:id`
  - `POST /api/jobs`
  - `PUT /api/jobs/:id`
  - `DELETE /api/jobs/:id`
- 常见状态码：`400` 参数/格式/业务校验错误；`404` 记录不存在或未知接口；`405` 非白名单方法；`409` 唯一性冲突、状态冲突、记录已删除或部门/职位仍被引用；`500` 数据库/服务器错误（默认返回通用提示，写接口校验类错误返回具体原因）。
- `GET /api/health` 返回 `writeEndpoints` 当前白名单列表。

## 字段语义（与旧软件核对）

| 字段 | 语义 | 依据 |
| --- | --- | --- |
| `TEmployee.EmpEnable` | `1`=启用，`0`=停用（旧软件“注销”，日志 `Event=注销/取消注销`，字段 `取消注销: True/False` 与 `EmpEnable` 同步） | `TLog` 样本与 `TEmployee` 对照 |
| `TEmployee.Sex` | `0`=男，`1`=女（bit；旧软件 `Sex: 男/女` 日志与库值对照） | `TLog` `Event=Employee` 样本 |
| `TEmployee.isBlackCard` | 黑名单标志，`1`=在黑名单；`Blcklist` 表为空且无任何视图/过程引用，`TEmployeeBlack` 表不存在，旧视图 `VEmployee` 直接返回 `TEmployee.isBlackCard` | `sysobjects`/`syscomments` 只读查证 |
| `TEmployee.DeptID` | 部门，关联 `TDeptA.DeptID`；`0`=未分配 | 既有实现与库内数据 |
| `TEmployee.JobID` | 职位，关联 `TJob.JobID`；`0`=未分配（当前真实员工均为 0） | 库内数据 |
| `TEmployee.EndDate` | 有效期截止，按日期编辑后存 `YYYY-MM-DD 23:59:59`；若只改其他字段且日期未变，保留库内原时间 | 既有实现 + 本次约束 |
| `TEmployee.Note1` | 备注，`nvarchar(50)` | 库表结构 |
| `TDeptA` | 部门字典（`DeptID` IDENTITY）；**无软删除列**，未被 `TEmployee`/`TUserDept` 引用时允许物理删除 | 库表结构 |
| `TJob` | 职位字典（`JobID` IDENTITY）；**无软删除列**，未被 `TEmployee` 引用时允许物理删除 | 库表结构 |

## 人员编辑与状态

### `PUT /api/employees/:id`

更新未删除员工资料。请求体为 JSON 对象；未提供的字段保持不变，`null`/空串可清空可空字段（`cardNo`、`birthday`、`note`）。成功返回 `200`。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `employeeName` | string | 否（提供时非空） | 姓名，最多 50 字符；最终不能为空 |
| `employeeCode` | string | 否（提供时非空） | 工号，最多 50 字符；最终不能为空；改动时校验唯一性（409） |
| `cardNo` | string | 否 | 卡号，最多 50 字符；空=解绑；改动且非空时校验唯一性（409） |
| `deptId` | int | 否 | `0`=未分配；`>0` 必须存在于 `TDeptA`（400） |
| `jobId` | int | 否 | `0`=未分配；`>0` 必须存在于 `TJob`（400） |
| `sex` | int | 否 | `0`=男，`1`=女 |
| `birthday` | string/null | 否 | `YYYY-MM-DD`，空/null 清空为 `NULL` |
| `endDate` | string | 否（提供时非空） | 有效期至 `YYYY-MM-DD`，存 `23:59:59`，必须晚于登记日期（400） |
| `note` | string | 否 | 写入 `Note1`，最多 50 字符 |

- 无任何字段变化时返回 `{ ok:true, changed:false, changedFields:[], log:null, message:"未检测到字段变化，未写入数据库" }`，不写库、不写日志。
- 有变化时写 `TLog`：`Event='编辑人员资料'`，`msg` 形如 `工号: 99002\r\n姓名: 新姓名\r\n卡号: 旧 -> 新\r\n...`（与旧软件差异日志格式一致，超过 200 字符截断）。
- 错误：`400` 参数/字段无效；`404` 员工不存在；`409` 员工已删除、工号冲突、卡号冲突。

### `POST /api/employees/:id/status`

请求体 `{ "enabled": true | false }`（也接受 `1/0`、`"true"/"false"`、`"1"/"0"`）。

- `enabled:false` → `EmpEnable=0`，写 `TLog` `Event='注销'`，`msg`：`工号: ...\r\n姓名: ...\r\n取消注销: True -> False\r\n`。
- `enabled:true` → `EmpEnable=1`，写 `TLog` `Event='取消注销'`，`msg`：`工号: ...\r\n姓名: ...\r\n取消注销: False -> True\r\n`。
- 错误：`400` 参数无效；`404` 不存在；`409` 已删除或已处于目标状态。

### `POST /api/employees/:id/blacklist`

请求体 `{ "blacklisted": true | false }`。写 `TEmployee.isBlackCard=1/0` 与 `TimeStamp=GETDATE()`，写 `TLog` `Event='黑名单'`，`msg`：`工号: ...\r\n姓名: ...\r\n黑名单: False -> True\r\n`。

- 错误：`400` 参数无效；`404` 不存在；`409` 已删除或已处于目标状态。

### `DELETE /api/employees/:id`

按旧软件语义软删除：`Deleted=1`、`EmpEnable=0`、`isBlackCard=0`，清空 `EmployeeCode`/`EmployeeName`/`CardNo`/`pin`/`Note1`、`Birthday`/`LeaveDate` 置 NULL、`JobID=0`、`DeptID=0`、`Status=NULL`、刷新 `TimeStamp`；写 2 条 `TLog`（`Event='Employee'` 删除详情、`Event='删除'` 简要记录）。不做物理删除（`EmployeeDelete` 触发器会 `ROLLBACK`）。

- 错误：`404` 不存在；`409` 已删除。

### `PUT /api/employees/:id/card`

绑定/换卡：请求体 `{ "cardNo": "..." }`（必填非空，最多 50 字符）。校验卡号唯一性（409，排除本人），写 `TLog` `Event='编辑人员资料'`（`卡号: 旧 -> 新`）。

- 错误：`400` 卡号为空/与当前卡号相同；`404` 不存在；`409` 已删除或卡号被占用。

### `DELETE /api/employees/:id/card`

解绑：清空 `TEmployee.CardNo`，写 `TLog` `Event='编辑人员资料'`（`卡号: 旧 -> `）。

- 错误：`404` 不存在；`409` 已删除或当前未绑定卡片。

## 部门与职位维护

两张字典表均无软删除列，删除实现为“引用检查 + 物理删除”；如后续需要软删除需先变更表结构（本次不改库结构）。

### 部门

| 接口 | 说明 |
| --- | --- |
| `GET /api/departments` | 列表，含 `employeeCount`（含已删除）与 `activeEmployeeCount` |
| `POST /api/departments` | 新增，请求体 `{ deptName, deptCode?, note? }`，`deptName` 必填 ≤50；返回 `201` + `deptId`；重名 `409` |
| `PUT /api/departments/:id` | 改名/改编码/改备注，字段未提供保持不变；`deptName` 提供时非空；返回 `changed`；不存在 `404`，重名 `409` |
| `DELETE /api/departments/:id` | 若被 `TEmployee.DeptID` 或 `TUserDept.DeptID` 引用返回 `409`；未引用则物理删除并写 `TLog` `Event='部门'`；不存在 `404` |

### 职位

| 接口 | 说明 |
| --- | --- |
| `GET /api/jobs` | 列表，含 `employeeCount` / `activeEmployeeCount` |
| `POST /api/jobs` | 新增，请求体 `{ jobName, jobCode?, note? }`，`jobName` 必填 ≤200，`jobCode` ≤50，`note` ≤200；返回 `201` + `jobId`；重名 `409` |
| `PUT /api/jobs/:id` | 修改，逻辑同部门；不存在 `404`，重名 `409` |
| `DELETE /api/jobs/:id` | 被 `TEmployee.JobID` 引用返回 `409`；未引用则物理删除并写 `TLog` `Event='职位'`；不存在 `404` |

## 只读查询接口

| 接口 | 参数 | 说明 |
| --- | --- | --- |
| `GET /api/meta` | — | 筛选项：`departments`、`jobs`、`doors`（含历史门）、`eventTypes`、`alarmTypes` |
| `GET /api/employees` | `q`、`dept`、`status`、`page`、`pageSize` | 人员分页；新增返回 `jobId/jobName/sex/sexText/birthday/empEnable/blacklisted`；`status=blacklist` 仅未删除行 |
| `GET /api/cards` | `q`、`dept`、`status`、`page`、`pageSize` | 卡片分页（来自 `TEmployee.CardNo`，新增 `dept` 筛选） |
| `GET /api/access-groups` | — | 权限组 `TACCESS` + 关联项 `TAccessItems`（含门名/控制器名） |
| `GET /api/door-times` | `includeDeleted=0/1` | 门开放时段 `TDoorTime`；默认仅 `Deleted=0`；`frmTime/toTime` 返回 `HH:mm:ss`（库内日期为 1899-12-30，仅时间有意义） |
| `GET /api/holidays` | — | 节假日 `THoliday` 列表（当前表 0 行） |
| `GET /api/alarms` | `from`、`to`、`door`、`alarmType`、`q`、`page`、`pageSize` | 报警记录 `TAlarm` 分页只读查询；`q` 匹配照片文件名/备注；类型名来自 `TEventType` |
| `GET /api/reports/events` | `groupBy=day/employee/door`、`from`、`to`、`q`、`card`、`door`、`eventType`、`page`、`pageSize` | 进出记录汇总（每日/每人/每门），返回 `total/inCount/outCount/otherCount` 等统计；`inCount`=事件类型 `11` 进门，`outCount`=事件类型 `10` 出门，`otherCount`=其余 |
| `GET /api/reports/events.csv` | 同 `/api/reports/events`（忽略分页） | 按当前分组导出 CSV（UTF-8 BOM，最多 50000 组，响应头 `X-Export-Rows` / `X-Export-Truncated`） |

### 报表字段

- `day`：`day`、`total`、`inCount`、`outCount`、`otherCount`、`employeeCount`、`doorCount`、`firstTime`、`lastTime`。
- `employee`：`employeeId`、`employeeName`、`employeeCode`、`total`、`inCount`、`outCount`、`otherCount`、`doorCount`、`firstTime`、`lastTime`（`EmployeeID=0` 显示“未匹配”）。
- `door`：`doorId`、`doorName`、`total`、`inCount`、`outCount`、`otherCount`、`employeeCount`、`firstTime`、`lastTime`。

筛选参数与 `/api/events` 一致：`from`/`to` 支持 `YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm[:ss]`（`T` 分隔也可），仅日期时 `to` 含当天 23:59:59；`q` 姓名/工号模糊匹配；`card` 卡号模糊匹配；`door`/`eventType` 精确匹配。日期/分组/分页参数非法返回 `400`。

## 示例

```bash
# 编辑员工（仅提供要修改的字段，其余保持不变）
curl -X PUT 'http://127.0.0.1:8099/api/employees/891' \
  -H 'Content-Type: application/json' \
  -d '{"employeeName":"张三","deptId":1,"jobId":1,"sex":0,"birthday":"2000-01-01","endDate":"2035-12-31","note":"测试"}'

# 停用 / 启用
curl -X POST 'http://127.0.0.1:8099/api/employees/891/status' -H 'Content-Type: application/json' -d '{"enabled":false}'

# 黑名单
curl -X POST 'http://127.0.0.1:8099/api/employees/891/blacklist' -H 'Content-Type: application/json' -d '{"blacklisted":true}'

# 换卡 / 解绑
curl -X PUT 'http://127.0.0.1:8099/api/employees/891/card' -H 'Content-Type: application/json' -d '{"cardNo":"99990003"}'
curl -X DELETE 'http://127.0.0.1:8099/api/employees/891/card'

# 部门/职位
curl -X POST 'http://127.0.0.1:8099/api/departments' -H 'Content-Type: application/json' -d '{"deptName":"测试_部门"}'
curl -X PUT 'http://127.0.0.1:8099/api/departments/10' -H 'Content-Type: application/json' -d '{"deptName":"测试_部门2"}'
curl -X DELETE 'http://127.0.0.1:8099/api/departments/10'

# 报表与 CSV
curl 'http://127.0.0.1:8099/api/reports/events?groupBy=day&from=2026-12-15&to=2026-12-16'
curl -OJ 'http://127.0.0.1:8099/api/reports/events.csv?groupBy=door&from=2026-12-15&to=2026-12-16'
```
