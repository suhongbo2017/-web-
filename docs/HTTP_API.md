# HTTP API 说明（v3 数据维护增量）

> 相关文档：[README](../README.md) · [交接文档](HANDOVER.md) · [使用说明](USAGE.md) · [数据库结构](SCHEMA.md) · [控制器历史残余卡方案](CONTROLLER_STALE_CARDS_PLAN.md)。本文为接口字段/状态码明细；部署与旧软件关系见 HANDOVER，逐页操作见 USAGE。
>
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
  - `POST /api/download/all-cards`
  - `POST /api/download/card`
  - `POST /api/download/cards`
  - `POST /api/download/update`
  - `DELETE /api/error-logs`
  - `POST /api/error-logs/clear`
  - `POST /api/client-errors`
- 常见状态码：`400` 参数/格式/业务校验错误；`404` 记录不存在或未知接口；`405` 非白名单方法；`409` 唯一性冲突、状态冲突、记录已删除、部门/职位仍被引用或已有下发指令正在执行；`415` `POST /api/client-errors` 非 JSON 请求；`429` 前端错误上报超过每分钟限制；`500` 数据库/服务器错误（默认返回通用提示，写接口校验类错误返回具体原因）；`502` 门禁软件返回失败/非法应答/等待应答超时；`503` 门禁软件控制接口未启用、应答端口被占用或缺少可用 `TUser` 账号。
- `GET /api/health` 返回 `writeEndpoints` 当前白名单列表。

## 字段语义（与旧软件核对）

| 字段 | 语义 | 依据 |
| --- | --- | --- |
| `TEmployee.EmpEnable` | `1`=启用，`0`=停用（旧软件“注销”，日志 `Event=注销/取消注销`，字段 `取消注销: True/False` 与 `EmpEnable` 同步） | `TLog` 样本与 `TEmployee` 对照 |
| `TEmployee.Sex` | `0`=男，`1`=女（bit；旧软件 `Sex: 男/女` 日志与库值对照） | `TLog` `Event=Employee` 样本 |
| `TEmployee.isBlackCard` | 黑名单标志，`1`=在黑名单；`Blcklist` 表为空且无任何视图/过程引用，`TEmployeeBlack` 表不存在，旧视图 `VEmployee` 直接返回 `TEmployee.isBlackCard` | `sysobjects`/`syscomments` 只读查证 |
| `TEmployee.DeptID` | 部门，关联 `TDeptA.DeptID`；`0`=未分配。新增员工未传部门时按名称查 `TDeptA.DeptName='金恒晟科技'` 取 DeptID；显式传 `0` 保持未分配 | 既有实现与库内数据 + v4 默认值约定 |
| `TEmployee.JobID` | 职位，关联 `TJob.JobID`；`0`=未分配（当前真实员工均为 0） | 库内数据 |
| `TEmployee.EndDate` | 有效期截止，按日期编辑后存 `YYYY-MM-DD 23:59:59`；若只改其他字段且日期未变，保留库内原时间 | 既有实现 + 本次约束 |
| `TEmployee.Note1` | 备注，`nvarchar(50)` | 库表结构 |
| `TDeptA` | 部门字典（`DeptID` IDENTITY）；**无软删除列**，未被 `TEmployee`/`TUserDept` 引用时允许物理删除 | 库表结构 |
| `TJob` | 职位字典（`JobID` IDENTITY）；**无软删除列**，未被 `TEmployee` 引用时允许物理删除 | 库表结构 |

## 人员新增与取号

### `GET /api/employees/next-code`

只读取号接口（无需写库）：返回下一个自动生成的工号。

```json
{ "ok": true, "nextEmployeeCode": "11273" }
```

- 取号规则：`TEmployee` 中纯数字且可安全转为 SQL `int` 的工号（1–9 位数字，≤999999999）取最大值 `+1`；当前库最大为 `11272`，故返回 `11273`。库内 10 位纯数字串（如 `2323323232`）不参与取号，避免 `CAST AS int` 溢出。
- `GET /api/meta` 同时返回 `nextEmployeeCode`、`defaultDeptId`（按名称查「金恒晟科技」，找不到为 `null`）、`defaultDeptName`，供前端初始化新增表单。

### `POST /api/employees`

新增员工，写入 `TEmployee` + `TLog`（`Event='Employee'`），成功返回 `201`。前端新增表单会自动预填下一个工号并把工号设为必填、姓名非必填、默认选中「金恒晟科技」、默认登记日期=今天、有效期=登记日期+5 年。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `employeeName` | string | 否 | 姓名，最多 50 字符；未传/`null`/空串存 `''`；后端不再因缺姓名返回 400 |
| `employeeCode` | string | 否（前端表单必填） | 工号，最多 50 字符。前端新增表单预填并设 `required`（清空/纯空格提交被浏览器/前端拦截）；后端未传、`null` 或空字符串时在事务内自动生成下一个升序工号；传入非空时照旧唯一校验，重复返回 `409` |
| `cardNo` | string | 否 | 卡号，最多 50 字符；空卡号允许（无卡）。非空必须是纯数字且数值在 0..16777215（24 位，旧控制器上限），否则返回 `400`（超范围提示“卡号超过 24 位范围（最大 16777215），旧门禁软件会截断导致无法下发”）；重复返回 `409` 并说明占用者。原因：旧软件 `DownloadCard` 按低 24 位截断后与库内 `CardNo` 比对，更大的卡号下发会返回“操作的对象不存在” |
| `deptId` | int | 否 | 未传/`null`/空串 → 按名称查 `TDeptA.DeptName='金恒晟科技'` 的 DeptID（不硬编码 ID；名称不存在返回 `400`）；显式传 `0` → 保留未分配；`>0` 必须存在于 `TDeptA`（否则 `400`） |
| `regDate` | string | 否 | 登记日期 `YYYY-MM-DD`，默认今天 00:00:00 |
| `endDate` | string | 否 | 有效期至 `YYYY-MM-DD`（存当天 `23:59:59`），默认 `regDate + 5 年` 同月同日；登记日为 2/29 且目标年非闰年时取 2/28；必须晚于登记日期（`400`） |
| `note` | string | 否 | 备注写入 `Note1`，最多 50 字符 |

成功响应示例：

```json
{
  "ok": true,
  "employeeId": 892,
  "employeeCode": "11273",
  "employeeName": "",
  "cardNo": null,
  "deptId": 1,
  "deptName": "金恒晟科技",
  "regDate": "2026-12-16",
  "endDate": "2031-12-16",
  "note": null,
  "reusedDeletedRow": true,
  "mode": "reuse-soft-deleted-row",
  "log": "已写入 TLog（Event=Employee）"
}
```

- 若存在软删除空白行（`Deleted=1 AND EmployeeCode='' AND EmployeeName=''`），优先复用并沿用原 `EmployeeID`；否则 `INSERT` 自增。
- 自动工号在事务内使用 `UPDLOCK, HOLDLOCK` 读取最大值，避免并发新增取到重复工号；手工工号重复返回 `409`。
- 空姓名仍会正常写 `TLog`（`姓名: ` 为空），人员列表与事件列表显示为“—/ID/未匹配”，不会报错。
- 前端提交成功后刷新人员列表、概览及 `next-code`。

## 人员编辑与状态

### `PUT /api/employees/:id`

更新未删除员工资料。请求体为 JSON 对象；未提供的字段保持不变，`null`/空串可清空可空字段（`cardNo`、`birthday`、`note`）。成功返回 `200`。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `employeeName` | string | 否 | 姓名，最多 50 字符；可为空（未提供保持不变，`null`/空串清空为 `''`） |
| `employeeCode` | string | 否（提供时非空） | 工号，最多 50 字符；最终不能为空；改动时校验唯一性（409） |
| `cardNo` | string | 否 | 卡号，最多 50 字符；空=解绑。**仅在卡号发生变化时校验**：新卡号非空必须为纯数字且 0..16777215（24 位），否则 `400`；与库内原值相同时不校验范围，便于保留/编辑历史高卡号员工的其他字段。改动且非空时校验唯一性（409） |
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

绑定/换卡：请求体 `{ "cardNo": "..." }`（必填非空，最多 50 字符）。**始终校验新卡号**：必须为纯数字且 0..16777215（24 位），超出或非法返回 `400`（旧控制器仅支持 24 位，超范围会被旧软件截断导致无法下发）；校验卡号唯一性（409，排除本人），写 `TLog` `Event='编辑人员资料'`（`卡号: 旧 -> 新`）。

- 错误：`400` 卡号为空/非纯数字/超出 24 位范围（最大 16777215）/与当前卡号相同；`404` 不存在；`409` 已删除或卡号被占用。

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

## 门禁数据下发接口（需启用老软件 UDP 接口）

仅实现旧软件官方“门禁软件控制接口”中的三种**数据**命令：`DownloadCards`、`DownloadCard`、`Update`。**不提供、不暴露 `OpenDoor`、`CloseDoor`、`LockDoor`、`SetAlarm` 等任何控制命令**；未知路径返回 `404`，非白名单方法返回 `405`。

协议：UDP JSON 发送到旧软件 `Config.ini` 的 `[RUNCONFIG] ServerPort`（代码缺省/标准示例 `8005`，应答发回 `ServerPort-1` 示例 `8004`）；`Result=-1` 成功。**当前本机部署**：旧软件安装路径 `E:\Program Files\access\智能门禁管理系统`，`Config.ini` 的 `[RUNCONFIG] ServerPort=8002`，`config.json` 指定 `control.host=10.10.0.2`（应答端口 `8001`），2026-12-17 只读核对 `GET /api/download/status` 为 `enabled:true`；实际以代码、当前 `config.json` 与 `Config.ini` 为准，动态状态请现查状态接口。发送 JSON 字段固定为 `Cmd`、`ControlID`、`Target`、`UserCode`、`UserID`（`DownloadCard` 额外 `Card`）。`ControlID` 来自 `TControl.ControlID`，`Target` 来自 `TControl.Name`（`ControlID=0` 时为空串），`UserCode`/`UserID` 来自 `TUser`（只读查询 `UserID`/`UserCode`/`UserName`，不读取/返回密码字段；可用 `config.json` 的 `control.userId`/`control.userCode` 覆盖，默认取第一行），`Card` 来自 `TEmployee.CardNo` 并校验存在且未删除。端口优先级：`ACCESS_CONTROL_PORT` 环境变量 > `config.json control.port` > `Config.ini [RUNCONFIG] ServerPort` > `8005`。

### `GET /api/download/status`

只读检测状态，不发送任何 UDP 指令。返回示例字段：

- `enabled`：是否检测到目标端口 UDP 监听且应答端口（`ServerPort-1`）空闲。
- `port`：`host`、`port`、`responsePort`、`source`（`config.ini`/`config`/`env`/`default`）、`timeoutMs`、`retries`、`retryDelayMs`。
- `configIni`：`path`、`found`、`serverPort`、`error`（仅解析 `ServerPort`）。
- `listening`：`detectionAvailable`、`targetListening`、`portListeners`、`responsePortInUse`、`responsePortListeners`。
- `controllers`：`[{ controlId, name, enable, online }]`（来自 `TControl`）。
- `accounts`：`[{ userId, userCode, userName }]`（不含密码字段）；`selectedAccount` / `accountError`。
- `commands`：`["DownloadCards","DownloadCard","Update"]`。
- `enableHint`：未启用时给出 `Config.ini` 启用步骤与端口占用提示。

### `POST /api/download/all-cards`

`DownloadCards`：向指定控制器下发全部卡。请求体只接受 `{ "controlId": 整数 }`（正整数，必须存在于 `TControl`；`0` 返回 `400`）。

### `POST /api/download/card`

`DownloadCard`：下发指定卡。请求体只接受 `{ "controlId": 整数, "cardNo": "数字串" }`。`controlId=0` 表示全部控制器（发送 `ControlID=0, Target=""`）；`cardNo` 为 1–50 位数字字符串，必须在 `TEmployee` 中存在且 `Deleted=0`，否则 `404`。

### `POST /api/download/cards`（批量下发）

批量 `DownloadCard`：按“每张卡 × 每台控制器”逐条串行发送，返回逐条结果。请求体只接受 `{ "cards": ["卡号1", "卡号2"], "controlIds": [8, 9] }`：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `cards` | 是 | 卡号字符串数组；每项为 1–50 位数字字符串；按输入顺序去重后 1–50 张 |
| `controlIds` | 是 | 控制器 ID 整数数组；每项为正整数（1–2147483647）；去重后 1–10 台。**必填且非空，不支持空数组、`controlId=0` 或数组中包含 `0` 表示全部控制器**（`400`）；需逐台列出控制器，以便按台返回结果 |

语义与校验（按顺序）：

1. 请求体字段白名单仅 `cards`/`controlIds`；非对象、非数组、空数组、卡号格式非法、`controlIds` 非法/含 `0`、去重后超过 50 张卡或 10 台控制器、携带额外字段（如 `cmd`）均返回 `400`，不查询数据库、不发送 UDP。
2. 卡号先在 `TEmployee` 校验：必须全部存在且 `Deleted=0`。**任一张不存在/已删除则整批返回 `400`**（`missingCards` 列出缺失卡号），不发送任何指令（不做逐条标记失败）。重复卡号先去重。
3. 控制器逐台校验存在于 `TControl`；任一不存在返回 `404`（`missingControlIds` 列出缺失 ID），不发送任何指令。
4. 发送前检测是否启用（未检测到 UDP 监听/应答端口被占用返回 `503`，响应带 `hint`、`port`、`listening`，沿用单条接口的启用提示），不发送任何指令。
5. 批量下发与单条下发共用同一进程内互斥锁：整批期间持锁（批内严格串行，第一条未应答不会发送第二条），期间其它单条/批量下发返回 `409`（`busy:true`）。
6. 每条独立调用 `DownloadCard`（JSON 字段 `Cmd`/`ControlID`/`Target`/`UserCode`/`UserID`/`Card`，`Target` 为对应 `TControl.Name`，不使用 `ControlID=0`），每条有独立超时（`control.timeoutMs`，默认 4000ms、不重试）；单条失败（`Result != -1`、非法应答、超时等）只标记该条失败，继续后续条目。

批量执行完成返回 `200`（即使部分或全部条目失败；`ok` 表示 `failureCount === 0`）：

```json
{
  "ok": false,
  "total": 4,
  "cardCount": 2,
  "controllerCount": 2,
  "successCount": 3,
  "failureCount": 1,
  "results": [
    {
      "cardNo": "3940431393",
      "employeeName": "李永红",
      "controlId": 8,
      "controllerName": "R",
      "ok": true,
      "cmd": "DownloadCard",
      "result": -1,
      "note": "下发成功（Result=-1）",
      "message": "下发成功（Result=-1）",
      "elapsedMs": 18,
      "reply": { "UID": "", "Cmd": "DownloadCard", "Result": -1 },
      "rawReply": "{\"UID\":\"\",\"Cmd\":\"DownloadCard\",\"Result\":-1}"
    },
    {
      "cardNo": "3940431393",
      "employeeName": "李永红",
      "controlId": 9,
      "controllerName": "L",
      "ok": false,
      "cmd": "DownloadCard",
      "result": 0,
      "note": "控制器忙",
      "message": "门禁软件返回失败（Result=0）",
      "elapsedMs": 16,
      "reply": { "UID": "", "Cmd": "DownloadCard", "Result": 0, "Note": "控制器忙" },
      "rawReply": "{\"UID\":\"\",\"Cmd\":\"DownloadCard\",\"Result\":0,\"Note\":\"控制器忙\"}"
    }
  ]
}
```

- `results` 顺序固定为外层 `cards`（去重后输入顺序）× 内层 `controlIds`（去重后输入顺序）。
- 每条结果字段：`cardNo`、`employeeName`（来自 `TEmployee.EmployeeName`，可为 `null`）、`controlId`、`controllerName`、`ok`、`cmd`、`result`（旧软件 `Result`，超时为 `null`）、`note`（优先取旧软件应答的 `Note`/`Message`/`Msg`，缺失时回退 `message`）、`message`（成功/失败说明，失败时含错误原因）、`elapsedMs`、`reply`/`rawReply`（旧软件应答，超时为 `null`）；停用员工条目额外带 `warning`（仍按卡号下发）。
- 校验/未启用/加锁失败仍返回对应错误码（`400`/`404`/`409`/`503`），响应体 `{ ok:false, error, message, ... }`（例如 `missingCards`、`missingControlIds`、`hint`、`busy`）。
- 本接口只读 `TEmployee`/`TControl`/`TUser`，不写库；不修改旧软件文件或服务，不向控制器 IP 直连。

示例（测试/联调请使用模拟端口，避免误发真实控制器）：

```bash
curl -X POST 'http://127.0.0.1:8099/api/download/cards' \
  -H 'Content-Type: application/json' \
  -d '{"cards":["3940431393","138477"],"controlIds":[8,9]}'
```

页面用法：在“门 / 设备”页“批量下发”区输入姓名/工号/卡号搜索，勾选多张卡片（已选以标签显示、可移除、可“全选当前结果”；停用/黑名单标注不可选），勾选控制器（可全选，来自 `TControl`），点击“批量下发”后在二次确认框核对卡片数与控制器名称；完成后显示逐条成功/失败、`Result`、旧软件 `Note`/错误与耗时。

### `POST /api/download/update`

`Update`：更新指定控制器参数。请求体只接受 `{ "controlId": 整数 }`（正整数，必须存在于 `TControl`；`0` 返回 `400`）。

### 响应与错误

成功 `200`：

```json
{
  "ok": true,
  "cmd": "DownloadCards",
  "target": "R",
  "controlId": 8,
  "result": -1,
  "reply": { "UID": "", "Cmd": "DownloadCards", "Result": -1 },
  "rawReply": "{\"UID\":\"\",\"Cmd\":\"DownloadCards\",\"Result\":-1}",
  "elapsedMs": 15,
  "attempts": 1,
  "message": "下发成功（Result=-1）"
}
```

下发失败（`Result != -1` / 非法应答 / 超时）返回 `502`，响应保留 `{ ok:false, cmd, target, result, reply, rawReply, elapsedMs, error, message }`；未启用或应答端口占用返回 `503`，包含 `hint`、`port`、`listening` 与启用步骤；请求体/校验错误 `400`，控制器/卡号不存在 `404`；并发下发进行中返回 `409`（`busy:true`，一次只允许一条指令）。所有下发接口默认 `timeoutMs=4000`、`retries=0`（可配置，不重复下发）。批量接口 `POST /api/download/cards` 执行完成返回 `200` 汇总（含逐条失败，`ok` 表示全部成功）；校验/未启用/并发错误沿用上述 `400`/`404`/`409`/`503`。

示例（测试/联调请使用模拟端口，避免误发真实控制器）：

```bash
curl 'http://127.0.0.1:8099/api/download/status'

# 仅在旧软件已启用 ServerPort 后使用；以下为请求格式示例
curl -X POST 'http://127.0.0.1:8099/api/download/all-cards' \
  -H 'Content-Type: application/json' -d '{"controlId":8}'
curl -X POST 'http://127.0.0.1:8099/api/download/card' \
  -H 'Content-Type: application/json' -d '{"controlId":0,"cardNo":"12345678"}'
curl -X POST 'http://127.0.0.1:8099/api/download/cards' \
  -H 'Content-Type: application/json' -d '{"cards":["12345678","87654321"],"controlIds":[8,9]}'
curl -X POST 'http://127.0.0.1:8099/api/download/update' \
  -H 'Content-Type: application/json' -d '{"controlId":8}'

# 禁止的控制命令示例：返回 405（不暴露）
curl -i -X POST 'http://127.0.0.1:8099/api/download/opendoor' \
  -H 'Content-Type: application/json' -d '{}'
```

## 错误日志接口（诊断）

错误日志由 `lib/error-log.js` 管理：内存环形缓冲最近 500 条（快速查询）+ 按本地日期追加 JSONL 到 `logs/error-YYYY-MM-DD.log`（默认保留 10 天，单文件 5MB 上限）。日志条目字段：`id`、`time`（ISO UTC）、`level`（`error`/`warn`）、`source`（`server`/`http`/`db`/`control-download`/`client`/`uncaught`）、`message`（≤2KB）、`stack`（≤4KB，可截断）、`context`（脱敏后的 JSON 对象）、`requestId`（可选）。脱敏规则见 README“错误日志”章节；接口不读取任意路径，只操作本应用受管日志。

### `GET /api/error-logs`

查询参数（均为单个字符串，重复参数返回 `400`）：

| 参数 | 说明 |
| --- | --- |
| `level` | `error` 或 `warn`，省略=全部 |
| `source` | `server` / `http` / `db` / `control-download` / `client` / `uncaught`，省略=全部 |
| `q` | 关键字（内存过滤，匹配消息/堆栈/上下文字段值/来源等，大小写不敏感，不拼接 SQL） |
| `from` / `to` | `YYYY-MM-DD`（按本地日 00:00:00 / 23:59:59.999）或 `YYYY-MM-DD HH:mm[:ss]` / ISO 时间；`from` 不得晚于 `to` |
| `page` | 页码，默认 `1`，范围 1–10000 |
| `pageSize` | 每页条数，默认 `50`，上限 `200` |
| `format` | `json`（默认）或 `csv`（等价导出 CSV，忽略分页导出全部匹配条目） |

响应 `200`：

```json
{
  "total": 3,
  "page": 1,
  "pageSize": 50,
  "totalPages": 1,
  "rows": [
    {
      "id": 3,
      "time": "2026-12-16T04:05:06.789Z",
      "level": "error",
      "source": "client",
      "message": "前端异常 token=[REDACTED]",
      "stack": "Error: ...",
      "context": { "operation": "client-report", "url": "http://127.0.0.1:8099/", "line": 1, "col": 2 },
      "requestId": null
    }
  ]
}
```

按时间倒序（最新在前）；参数非法（未知 `level`/`source`、非法日期、`pageSize>200`、重复参数、未知 `format`）返回 `400`。

### `GET /api/error-logs/export.csv`

接受与 `GET /api/error-logs` 相同的筛选参数（忽略分页），导出当前内存中全部匹配条目（最多 500 条）。响应 `text/csv; charset=utf-8`，带 UTF-8 BOM，文件名 `error-logs_<时间>.csv`，响应头 `X-Export-Rows` / `X-Export-Truncated: false`。列：`ID,时间,级别,来源,消息,堆栈,上下文,请求ID`；引号/逗号/换行按 CSV 转义，以 `= + - @` 等开头的单元格加 `'` 前缀防公式注入。

### `DELETE /api/error-logs` / `POST /api/error-logs/clear`

清空内存日志并删除 `logs/` 下全部受管 `error-YYYY-MM-DD.log` 文件；清空动作本身向当日文件追加一条 `source=server`、`operation=clear` 的操作记录（不进入内存，因此清空后 `GET /api/error-logs` 返回 `total:0, rows:[]`）。不可恢复，页面有确认提示。响应示例：

```json
{ "ok": true, "clearedEntries": 5, "deletedFiles": 2, "failedFiles": 0, "message": "错误日志已清空（内存 5 条，删除文件 2 个；不可恢复）" }
```

非白名单方法（如 `PUT /api/error-logs`、`POST /api/error-logs`）返回 `405`。

### `POST /api/client-errors`

接收前端 `window.onerror` / `unhandledrejection` / API 网络错误与 5xx 上报。仅接受 `Content-Type: application/json`（否则 `415`），请求体必须为 JSON 对象且只允许以下字段（额外字段 `400`）：

| 字段 | 必填 | 限制 |
| --- | --- | --- |
| `message` | 是 | 非空字符串，UTF-8 ≤ 2048 字节 |
| `stack` | 否 | 字符串，UTF-8 ≤ 4096 字节 |
| `url` | 否 | 字符串，UTF-8 ≤ 1024 字节 |
| `line` / `col` | 否 | 非负整数（0–1000000000），省略/`null` 存 `null` |
| `source` | 否 | 仅允许 `client`（省略默认 client） |

- 限流：每 IP 每分钟默认最多 30 条（`config.errorLog.clientRatePerMinute`，1–600），超出返回 `429`（`{error:"前端错误上报过于频繁…"}`）；请求会先在限流窗口计数。
- 超限/字段非法返回 `400`；成功返回 `204`（无响应体），写入 `source=client`、`level=error` 日志（`context` 含 `url/line/col/ip/operation=client-report`，`message`/`stack`/`url` 均先脱敏截断；`X-Request-Id` 头写入 `requestId`）。
- 前端上报使用 `sendBeacon`（降级为原始 `fetch`），上报失败不重试、不递归触发新上报。

## 只读查询接口

| 接口 | 参数 | 说明 |
| --- | --- | --- |
| `GET /api/meta` | — | 筛选项：`departments`、`jobs`、`doors`（含历史门）、`eventTypes`、`alarmTypes`；另含 `nextEmployeeCode`、`defaultDeptId`、`defaultDeptName` |
| `GET /api/employees/next-code` | — | 只读取下一个自动工号：`{ ok:true, nextEmployeeCode }` |
| `GET /api/employees` | `q`、`dept`、`status`、`sort`、`order`、`page`、`pageSize` | 人员分页；新增返回 `jobId/jobName/sex/sexText/birthday/empEnable/blacklisted`；`status=blacklist` 仅未删除行；支持排序白名单，默认 `EmployeeID ASC` |
| `GET /api/cards` | `q`、`dept`、`status`、`sort`、`order`、`page`、`pageSize` | 卡片分页（来自 `TEmployee.CardNo`，新增 `dept` 筛选）；支持排序白名单，默认 `EmployeeID ASC` |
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

### 人员/卡片排序参数

`/api/employees` 与 `/api/cards` 支持查询参数：

- `sort`：排序字段，仅允许下列白名单键；映射到后端固定 SQL 列/表达式（关联部门/职位、状态展示列亦使用固定 `CASE` 表达式），不接受任意 SQL 片段。
  - `GET /api/employees`：`employeeCode`、`employeeName`、`cardNo`、`deptName`、`jobName`、`state`、`regDate`、`endDate`。
  - `GET /api/cards`：`cardNo`、`employeeName`、`employeeCode`、`deptName`、`state`、`endDate`。
- `order`：`asc` 或 `desc`（大小写不敏感，默认 `asc`）。
- 未传 `sort` 时保持默认 `EmployeeID ASC` 不变；仅传 `order` 时按该方向排序 `EmployeeID`。
- 非法 `sort`（不在白名单、含空格/分号等注入串、重复参数）或非法 `order` 返回 `400`，响应 `{ "error": "..." }`；不会回退默认。
- 排序与 `q`/`dept`/`status`/`page`/`pageSize` 组合生效；人员/卡片列表当前没有 CSV 导出接口。

```bash
curl 'http://127.0.0.1:8099/api/employees?sort=employeeName&order=asc&status=active&page=1'
curl 'http://127.0.0.1:8099/api/cards?sort=cardNo&order=desc&page=2&pageSize=20'
# 非法参数：400
curl -i 'http://127.0.0.1:8099/api/employees?sort=employeeId'
curl -i 'http://127.0.0.1:8099/api/cards?sort=cardNo&order=sideways'
```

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
