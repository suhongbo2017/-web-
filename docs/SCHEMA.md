# AXData 数据库结构说明

> 探查时间：2026-12-15。所有信息通过 **只读 SELECT**（`INFORMATION_SCHEMA`、`sysobjects`、`sysindexes`、抽样查询）获得，未对数据库做任何写操作。
> 现有门禁软件 `AccessMain` 正在运行并持续写入事件表，因此行数、最新记录时间会持续变化。
> 标注约定：**【确定】** = 从系统视图/数据/关联查询直接验证；**【推断】** = 根据字段名、样例值与门禁业务常识推断，未经软件源码确认。

## 1. 环境与连接

| 项 | 值 | 依据 |
| --- | --- | --- |
| 数据库引擎 | Microsoft SQL Server 2000 SP4（`@@VERSION` 产品版本 `8.00.2305`） | 【确定】 |
| 实例 / 端口 | 实例 `.\MJ`，TCP `1688`（本应用配置 `127.0.0.1:1688`） | 【确定】 |
| 数据库名 | `AXData` | 【确定】 |
| 驱动配置 | `mssql`（tedious），`encrypt:false`、`trustServerCertificate:true`、`tdsVersion:"7_1"`、`useUTC:true` | 【确定】 |
| 时间存储 | `datetime` 为库内本地时间（UTC+8 墙上时间）；应用按 `useUTC:true` 读取后用 UTC 字段格式化，原样显示库内时间 | 【确定】 |

SQL Server 2000 不支持 `sys.objects` / `sys.indexes` / `OFFSET FETCH`，结构探查使用 `sysobjects`、`sysindexes`、`INFORMATION_SCHEMA`，分页使用 `TOP` 子查询。

## 2. 表清单（按行数排序，抽样）

`sysindexes.rows` 与 `COUNT(*)` 抽样于 2026-12-15，写操作全部来自正在运行的门禁软件，不是本应用。

### 2.1 主要业务表（有数据）

| 表名 | 行数（抽样） | 用途 | 确定/推断 |
| --- | ---: | --- | --- |
| `TEvent` | 约 603,400（持续增长） | 进出/刷卡事件流水（本应用“进出记录”数据源） | 【确定】 |
| `TLog` | 72,952 | 软件操作日志（登录、配置变更等） | 【推断】 |
| `TAlarm` | 51,404 | 报警事件记录 | 【推断】 |
| `TEmployee` | 890 | 人员档案 + 卡号（本应用“人员”“卡片”数据源） | 【确定】 |
| `TEventType` | 110 | 事件类型字典（`EventID` → 中文名称） | 【确定】 |
| `TDoorTime` | 32 | 门开放时段/时区规则 | 【推断】 |
| `ESDMode` | 12 | 防静电鞋/ESD 模式字典 | 【推断】 |
| `TDeptA` | 8 | 部门字典 | 【确定】 |
| `TKQTimeField` | 7 | 考勤时间段定义 | 【推断】 |
| `TAccessItems` | 6 | 权限组与门/控制器的关联项 | 【推断】 |
| `TACCESS` | 4 | 权限组（`ACCESSID`、名称） | 【确定】 |
| `TControl` | 2 | 门禁控制器/设备（IP、端口、序列号、在线标志） | 【确定】 |
| `TDoor` | 2 | 门定义（名称、所属控制器、启用/可见等） | 【确定】 |
| `TJob` | 2 | 岗位/工种字典 | 【推断】 |
| `TVersion` | 2 | 软件版本记录 | 【推断】 |
| `TUser` | 1 | 软件登录账号（含 `UserPassWord` 字段） | 【确定】 |
| `TMap` | 1 | 地图配置 | 【确定】 |
| `TKQOption` / `TKQRule` / `TKQRuleBindObject` / `TKQTimeStand` / `TKQTimeSystem` / `TUserArea` / `TUserController` / `TUserDept` / `TUserDoor` | 各 1 | 考勤配置、用户权限范围 | 【推断】 |

### 2.2 空表（0 行，共约 80 张，与本应用无关）

包括：`TEmpDeleted`、`TDoorStatus`、`TArea`、`TEmpAccess`、`TFingerprint`、`TVisitor`、`TVisitorAcs`、`ACSBlacklist`、`Blcklist`、`TWMCard`、`TWEvent`、`TWEventDetail`、`TMXCardMast`、`TPayInfo`、`TPayMonth`、`TPaySystem`、`TVideo`、`TWebLog`、`RecordUpdateLog`、`AcsInOut1`、`AcsInOutRecord1`、`SHWorker`、`QW*` 系列等。经 `INFORMATION_SCHEMA.COLUMNS` 检查，除 `TEmployee` 外含 `CardNo` 的表（`Blcklist`、`TEmpDeleted`、`TVisitor`、`TWMCard` 等）均为空，因此**当前没有独立的有效卡表**。

### 2.3 视图

数据库存在 `VEmployee`、`VEvent`、`VEventEmp`、`VDXCard`、`VEventAll`、`VAlarm` 等视图（`sysobjects.type='V'`）；本应用直接查询基表，未依赖视图。

## 3. 主要表字段

### 3.1 `TEvent`（进出/刷卡事件，27 列）

| 字段 | 类型 | 含义 | 确定/推断 |
| --- | --- | --- | --- |
| `EventID` | int | 主键，自增事件号 | 【确定】PK |
| `EventTime` | datetime | 刷卡/事件发生时间（库内本地时间） | 【确定】 |
| `EmployeeID` | int | 人员 ID，关联 `TEmployee.EmployeeID`；`0` 表示事件未关联到人员 | 【确定】关联 / `0` 语义【推断】 |
| `CardNo` | nvarchar(50) | 刷卡卡号 | 【确定】 |
| `DoorID` | int | 门 ID，关联 `TDoor.DoorID`；历史事件存在 1–6 号旧门，当前 `TDoor` 仅有 9、10 | 【确定】 |
| `ControlID` | int | 控制器 ID，关联 `TControl.ControlID` | 【确定】 |
| `Reader` | tinyint | 读头编号（样本为 NULL） | 【推断】 |
| `EventType` | tinyint | 事件类型，关联 `TEventType.EventID`：`10` 出门、`11` 进门、`1` 无效卡号、`3` 无效时区 | 【确定】 |
| `Modify` | tinyint | 记录修改标志（样本 NULL） | 【推断】 |
| `UserID` | int | 操作/关联用户 ID（样本 NULL） | 【推断】 |
| `ArformTime` | datetime | 确认/处理时间（样本 NULL） | 【推断】 |
| `PhotoFileName` | nvarchar(50) | 抓拍文件名/路径，格式 `YYYYMMDDHHmmss-<CardNo>`，当前全部非空 | 【确定】 |
| `VideoFile1` / `VideoFile2` | nvarchar(50) | 关联视频文件名（样本 NULL） | 【推断】 |
| `ESDValue` | smallint | 防静电检测值（样本 0） | 【推断】 |
| `EmpID` | nvarchar(40) | 人员编号（另一套编号，样本 NULL） | 【推断】 |
| `SaveTimeStamp` | nvarchar(40) | 保存时间戳（样本 NULL） | 【推断】 |
| `Note` | nvarchar(100) | 备注（样本 NULL） | 【确定】 |
| `ESDResistance` / `ESDResult` / `ESDMode` | varchar(100) | 防静电电阻、结果、模式（样本 NULL） | 【推断】 |
| `IsUpload` / `IsFinish` | int | 上传/处理状态标志（样本 NULL） | 【推断】 |
| `requestSerialCode` / `ReturnMessage` | nvarchar(50) | 请求流水号/返回消息（样本 NULL） | 【推断】 |
| `QRtext` | text | 二维码文本（样本 NULL） | 【推断】 |
| `RecordTime` | datetime | 记录时间（样本 NULL） | 【推断】 |

**索引（【确定】）**：`PK_TEvent`(EventID)、`index_time`(EventTime)、`index_emp`、`index_card`、`index_control`、`index_type`、`EmpTime`、`door`。

**抽样（2026-12-15）**：

- 时间范围：`2022-12-29 17:46:40` 起，最新记录随软件写入持续增加（探查期间从 603,345 增至 603,403+）。
- 事件类型分布（抽样）：`10 出门` 300,092、`11 进门` 290,694、`1 无效卡号` 12,475、`3 无效时区` 137。
- 门分布（抽样）：DoorID 4（168,146）、3（150,049）、6（85,928）、9（70,598）、5（50,061）、10（35,910）、1（26,135）、2（16,571）。
- `EmployeeID` 非 0 且有对应 `TEmployee` 的事件：385,089；`EmployeeID=0` 中可通过 `CardNo` 匹配到人员的：10,621（抽样时）。
- `PhotoFileName` 全表非空（约 60.3 万条），但本机 `智能门禁管理系统/EventPhoto` 目录下仅有空的日期子目录，未找到对应图片文件。

### 3.2 `TEmployee`（人员 + 卡号，70 列）

人员与卡片的核心字段：

| 字段 | 类型 | 含义 | 确定/推断 |
| --- | --- | --- | --- |
| `EmployeeID` | int | 主键，人员 ID | 【确定】PK |
| `EmployeeCode` | nvarchar(50) | 工号（如 `10010`） | 【确定】 |
| `EmployeeName` | nvarchar(50) | 姓名（中文） | 【确定】 |
| `EnglishName` | nvarchar(50) | 英文名（样本为空） | 【确定】 |
| `CardNo` | nvarchar(50) | 卡号；非空卡号 875 个且无重复（一人一卡） | 【确定】 |
| `pin` | nvarchar(10) | 密码/PIN（样本 `"0"` 或空） | 【推断】 |
| `EmpEnable` | bit | 是否启用；停用为 0 | 【确定】 |
| `Sex` | bit | 性别（取值语义未验证） | 【推断】 |
| `Birthday` | datetime | 生日 | 【确定】 |
| `PersonCode` | nvarchar(50) | 身份证号/人员编码（样本为空） | 【推断】 |
| `JobID` | int | 岗位，关联 `TJob`（样本多为 0） | 【推断】 |
| `DeptID` | int | 部门 ID，关联 `TDeptA.DeptID`；`0` 表示未分配 | 【确定】 |
| `Photo` | image | 人员照片二进制；全表 `COUNT(Photo IS NOT NULL)=0` | 【确定】 |
| `PhotoName` / `PhotoName2` | nvarchar(50) | 照片文件名；抽样为空 | 【确定】 |
| `RegDate` | datetime | 登记/生效日期 | 【确定】 |
| `EndDate` | datetime | 有效期截止 | 【确定】 |
| `ACCESSID` | int | 权限组，关联 `TACCESS.ACCESSID` | 【推断】 |
| `Deleted` | bit | 是否已删除 | 【确定】 |
| `Leave` / `LeaveDate` | bit / datetime | 离开/请假标志与时间（参与考勤） | 【推断】 |
| `Status` | int | 状态值（样本为 `1` 或 NULL，具体语义未验证） | 【推断】 |
| `isBlackCard` | bit | 是否黑名单卡（样本均为 false） | 【确定】 |
| `MaxCardTimes` / `CardTimesNow` | int | 卡最大使用次数/当前次数 | 【推断】 |
| `Note1`–`Note5` | nvarchar(50) | 备注（样本为空） | 【确定】 |
| `Remark1`–`Remark12` | varchar(50) | 扩展备注 | 【推断】 |
| `AcsString`、`QRCode`、`ESDMode`、`EmpID`、`BeInt`、`IsSpecial`、`IsUpload`、`LastUpdate`、`OLDACCESSID`、`InAndOut`、`isVisitor`、`EmpStrategyID`、`TimeStamp`、`TimeStampx`、`ShowCardNo`、`MapID`、`XPoint`、`YPoint`、`MapVisible`、`OwnerDoor`、`LastEventID`、`Event2EmpID`、`BeKQ`、`Password` 等 | — | 其他扩展字段（本应用未展示；`Password` 字段为人员密码类字段，不查询、不输出） | 【推断】 |

**抽样统计（2026-12-15）**：总行数 890；非空 `CardNo` 去重 875；`EmpEnable=1` 且未删除约 888–889（门禁软件运行中会有变动）；`Deleted=1` 0–1 行；`isBlackCard=1` 0 行。

**状态推导（本应用）**：`Deleted=1` → 已删除；否则 `EmpEnable=0` → 停用；否则 `isBlackCard=1` → 黑名单；否则 → 正常。

#### 3.2.1 `TEmployee` 写入语义（2026-12-15 只读分析 + 备份后验证）

**列与约束（【确定】）**：

- 共 70 列，主键 `PK_TEmployee(EmployeeID)`；`EmployeeID` 为 `int IDENTITY(1,1)`，当前 `IDENT_CURRENT=890`，现有 890 行 ID 连续 `1..890`（无空洞）。
- 非空列及默认值：`EmpEnable bit NOT NULL DEFAULT(1)`、`Sex bit NOT NULL DEFAULT(0)`、`Deleted bit NOT NULL`（**无默认值，插入必须显式给 0/1**）、`Leave bit NOT NULL DEFAULT(0)`、`BeKQ bit NOT NULL DEFAULT(1)`、`MapVisible bit NOT NULL DEFAULT(1)`、`ShowCardNo bit NOT NULL DEFAULT(1)`、`isBlackCard bit NULL DEFAULT(0)`、`isVisitor int NULL DEFAULT(0)`、`EmpStrategyID int NULL DEFAULT(0)`。其余列可空（`EmployeeCode`/`EmployeeName`/`CardNo` 等均为 `nvarchar(50)`）。
- 索引：`PK_TEmployee(EmployeeID)` 聚集索引；`Code`、`Name`、`CardNo`、`JobID`、`DeptID`、`AccessID` 等非唯一索引；**`CardNo` 无数据库唯一约束**（唯一性由应用校验；现有非空卡号无重复，空卡号为 `''` 共 15 行）。
- 触发器（均启用，`OBJECTPROPERTY(...,'ExecIsTriggerDisabled')=0`）：
  - `CheckEmpID`（`FOR INSERT,UPDATE`）：若 `EmpID` 为空则 `UPDATE TEmployee SET EmpID = NEWID()`；因此插入时 `EmpID` 可留 `NULL`，由触发器生成 GUID。
  - `EmployeeDelete`（`FOR DELETE`）：**无条件 `ROLLBACK`** — 禁止物理删除任何 `TEmployee` 行。
- 现有取值规律（【确定】）：`ACCESSID` 全部为 `1`（All Access）；`pin` 为 `'0'`（621）/`''`（260）/`'123456'`（9）；`Status` 为 `1`（719）或 `NULL`（171）；`JobID` 多为 0；`DeptID` 0 表示未分配；`RegDate` 为日期 00:00:00，`EndDate` 为日期 23:59:59（新登记默认 `RegDate+10年-3天`）；`TimeStamp` 为最后修改时间。

**编号生成（【确定】+【推断】）**：

- `EmployeeID`：自增主键，插入后通过 `SCOPE_IDENTITY()` 取得新 ID（当前下一个为 891）。
- `EmployeeCode`：旧软件按数字工号递增（最新记录 11255→11256→…→11272，非严格连续，存在 `10155-1`、`11229-3` 等手工格式；现有 3 个重复工号 `10495`/`10574`/`10575`）。本应用：工号留空时取 `MAX(CAST(EmployeeCode AS int)) WHERE EmployeeCode NOT LIKE '%[^0-9]%'` + 1；手工填写时拒绝与现有非空工号重复（409）。

**状态列含义（【确定】）**：

- `Deleted=1` → 已删除（软删除标记）；`EmpEnable=0` 且 `Deleted=0` → 停用（旧软件称“注销”，`TLog` 中记 `取消注销: True -> False`，样本 `EmployeeID=469 周红`，`TimeStamp` 与注销日志时间一致）；`isBlackCard=1` → 黑名单；其余正常。
- 概览统计口径：人员总数 = `Deleted=0` 的行数；正常/停用按 `EmpEnable`；已删除 = `Deleted=1`。默认人员列表只显示 `Deleted=0`，`status=deleted`/`status=all` 可查看软删除行。

**删除语义（【确定】）**：

- 旧软件**不物理删除**：`EmployeeDelete` 触发器 `ROLLBACK` 直接阻止 `DELETE`；`TEmpDeleted` 表结构为 `TEmployee` 去掉 20 个扩展列并新增自增 `DeleteID`，但全表 0 行，而 `TLog` 中 `Event='删除'` 672 条、`Event='Employee'` 删除 186 条，说明 `TEmpDeleted` 未被使用。
- 旧软件删除时写 `TLog` 两条：`Event='Employee'`（`删除\r\n工号: ...\r\n姓名: ...\r\n卡号: ...\r\nDeleted: False\r\n取消注销: False\r\n...`，197 字符）和 `Event='删除'`（`工号:X \r\n姓名:Y \r\n卡号:Z \r\n注销:是`）。
- `TLog`（`LogID` 自增，`msg nvarchar(200)`）显示：删除后控制器下载记录为 `489工号: \r\n姓名: \r\n卡号:0 \r\n注销:是 \r\n删除:是`，即该行仍在 `TEmployee` 中且被置 `Deleted=1`/`EmpEnable=0`、清空工号/姓名/卡号；随后新员工新增时复用该空行并沿用原 `EmployeeID`（样本：`EmployeeID=489` 原为 10571 刘志琼，2026-11-14 删除，2026-12-15 新增 11272 黄岁成仍为 489）。本应用删除接口按此语义软删除（并额外清空 `pin`/`Birthday`/`JobID`/`DeptID`/`LeaveDate`/`Note1`），新增时优先复用 `Deleted=1 AND EmployeeCode='' AND EmployeeName=''` 的空行。
- 本应用写 `TLog` 操作人固定 `UserCode='admin'`、`Computer=''`、`Result=1`，`msg` 截断至 200 字符，格式与旧软件一致；不写入 `TEmpDeleted`。

**新增字段填充（本应用）**：`EmployeeCode`、`EmployeeName`、`CardNo`（空为 `''`）、`pin=''`、`EmpEnable=1`、`Sex=0`、`Birthday=RegDate`、`JobID=0`、`DeptID`（默认 0）、`RegDate`（默认当天 00:00）、`EndDate`（默认 `RegDate+10年-3天 23:59:59`）、`ACCESSID=1`、`Deleted=0`、`[Leave]=0`、`BeKQ=1`、`MapVisible=1`、`ShowCardNo=1`、`Note1`、`Status=NULL`、`isBlackCard=0`、`EmpID=NULL`（触发器生成 GUID）、`isVisitor=0`、`EmpStrategyID=0`、`TimeStamp=GETDATE()`。

### 3.3 `TEventType`（事件类型字典，16 列）

字段：`EventID`(smallint PK)、`Event`(nvarchar(100)，中文名)、`Level`、`Visible`、`affirm`、`Alarm`、`InOut`、`Event0`–`Event5`（简/繁/英多语言名）、`Background`、`FrontColor`、`Voice`。

实际出现在 `TEvent` 中的类型（【确定】）：

| EventID | Event | 说明 |
| ---: | --- | --- |
| 1 | 无效卡号 | 刷卡卡号无效 |
| 3 | 无效时区 | 不在允许通行时段 |
| 10 | 出门 | 出方向刷卡事件 |
| 11 | 进门 | 进方向刷卡事件 |

### 3.4 `TDoor`（门，24 列，2 行）

字段：`DoorID`(PK)、`ControlID`、`DoorName`、`DoorSerial`、`DoorAddress`、`OpenTime`、`CloseOutTime`、`DoorAlerm2Long`、`PassBack`、`DoorEnable`、`DoorVisible`、`MapID`、`XPoint`、`YPoint`、`MapVisible`、`isKQ`、`isRepast`、`AlarmMast`、`AlarmTime`、`isMainDoor`、`ReaderIn`、`ReaderOut`、`MCardsOpen`、`MCardsOpenInOut`。

数据（【确定】）：

| DoorID | ControlID | DoorName（JSON 原文） | 应用显示名 | DoorEnable |
| ---: | ---: | --- | --- | --- |
| 9 | 8 | `{"Out":"R-出","In":"R-进"}` | R-进 / R-出 | true |
| 10 | 9 | `{"Out":"L-出","In":"L-进"}` | L-进 / L-出 | true |

`DoorName` 为 JSON 字符串是本软件的特点；`TEvent.DoorID` 为 1–6 的历史事件在 `TDoor` 中已无对应记录，应用回退显示为 `门#N`。

### 3.5 `TControl`（控制器/设备，46 列，2 行）

关键字段：`ControlID`(PK)、`Name`、`Code`、`Serial`、`Type`、`Enable`、`Online`、`IP`、`port`、`TimeTamp`、`DoorOpen`、`ByIP`、`AreaID`、`fireTime`、`AlarmTime` 等（其余为门禁板参数、消防/防盗输入输出、ESD 设置、梯控 JSON 等扩展列）。

数据（【确定】）：

| ControlID | Name | Serial | Type | IP : port | Enable | Online | TimeTamp（最后更新） |
| ---: | --- | --- | ---: | --- | --- | --- | --- |
| 8 | R | 1F4120 | 10 | 192.168.10.17:8000 | true | true | 2026-05-22 17:24:22 |
| 9 | L | 1F7150 | 10 | 192.168.10.18:8000 | true | true | 2026-05-22 17:25:20 |

`Online` 是数据库字段，由门禁软件维护，**不是实时在线探测**；本应用只读取该字段。

### 3.6 `TDeptA`（部门，6 列，8 行）

字段：`DeptID`(PK)、`UpDeptID`、`DeptLevel`、`Deptcode`、`DeptName`、`DeptNote`。

数据（【确定】）：1 金恒晟科技、3 兆科、4 家属、5 铝塑膜、6 涂布、7 食堂、8 金恒晟、9 All Access；`TEmployee.DeptID=0` 的人员显示为“未分配”。

### 3.7 其他关联表

- `TACCESS`（4 行）：`ACCESSID`、`AccessName`、`ACCESSNot`、`AcsSrting`、`UpAccessID`；示例：1 `All Access`、2 `金恒晟`。
- `TAccessItems`（6 行）：`AccessID`、`ControlID`、`DoorID`、`DoorIndex`、`TzItem`、`AccessNID`、`Type`、`STDoor`、`Forgive`，把权限组绑定到具体门/控制器。【推断】权限下发关系。
- `TDoorTime`（32 行）：`ID`、`ControlID`、`DoorID`、`Item`、`DoorTimeName`、`FrmTime`/`ToTime`、`Week1`–`Week7`、`Holiday`、`Deleted`、`PassBack` 等，为门开放时段规则。【推断】
- `TLog`（72,952 行）：`LogID`、`LogDateTime`、`UserCode`、`Event`、`msg`、`Result`、`Computer`，软件操作日志，本应用不展示。
- `TAlarm`（51,404 行）：`EventID`、`EventTime`、`DoorID`、`ControlID`、`AlarmType`、`PhotoFileName` 等，报警记录，本应用不展示。
- `TUser`（1 行）：`UserID`、`UserCode`、`UserName`、`UserPassWord` 等软件登录账号，本应用不查询、不暴露。

## 4. 表间关系（本应用使用）

```text
TEvent.EmployeeID  ──▶ TEmployee.EmployeeID             （左连接，取姓名/工号）
TEvent.EventType   ──▶ TEventType.EventID               （事件类型名称）
TEvent.DoorID      ──▶ TDoor.DoorID                     （门名称；历史 DoorID 可能无记录）
TEvent.ControlID   ──▶ TControl.ControlID               （控制器名称）
TEmployee.DeptID   ──▶ TDeptA.DeptID                    （部门名称）
TDoor.ControlID    ──▶ TControl.ControlID               （门所属设备）
TEmployee.CardNo   ──▶ 无独立卡表，卡片即人员卡号
```

所有查询都用 `LEFT JOIN`，保证历史事件（旧门 ID、`EmployeeID=0`、未知事件类型）仍能展示。

## 5. 抽样数据示例

`TEvent` 最新 2 条（2026-12-15 探查）：

```json
{"EventID":613554,"EventTime":"2026-12-15 17:23:17","EmployeeID":817,"CardNo":"13198317","DoorID":10,"ControlID":9,"EventType":11,"PhotoFileName":"20261215172317-13198317"}
{"EventID":613553,"EventTime":"2026-12-15 17:23:10","EmployeeID":817,"CardNo":"13198317","DoorID":10,"ControlID":9,"EventType":10,"PhotoFileName":"20261215172310-13198317"}
```

`TEmployee` 前 2 条：

```json
{"EmployeeID":1,"EmployeeCode":"10010","EmployeeName":"李永红","CardNo":"3940431393","DeptID":1,"EmpEnable":true,"Deleted":false,"RegDate":"2023-01-06","EndDate":"2033-01-03"}
{"EmployeeID":2,"EmployeeCode":"11255","EmployeeName":"陈英全","CardNo":"138477","DeptID":0,"EmpEnable":true,"Deleted":false,"RegDate":"2026-08-27","EndDate":"2036-08-24"}
```

## 5.1 备份与写操作记录

- 写库前备份：`D:\PI\backup\axdata-before-emp-write-20261215.bak`（`BACKUP DATABASE AXData ... WITH INIT`，268,386,816 字节 ≈ 256 MiB，`RESTORE VERIFYONLY` 通过）。
- 写操作仅限 `POST /api/employees`（新增，事务内 `INSERT`/复用空行 `UPDATE` + `TLog`）与 `DELETE /api/employees/:id`（软删除 `UPDATE` + 2 条 `TLog`）；全部 SQL 固定且参数化，其余查询仍走 `query()` 的只读白名单。

## 6. 数据特点与限制

1. **无独立卡表**：有效卡片存放在 `TEmployee.CardNo`，一卡一人（875 个非空卡号无重复）；空卡表 `Blcklist`/`TEmpDeleted`/`TVisitor` 等不参与查询。
2. **照片**：`TEmployee.Photo` 全为 NULL；`TEvent.PhotoFileName` 全非空，但 `智能门禁管理系统/EventPhoto` 目录无文件，因此前端只显示文件名/路径，不做缩略图。
3. **历史门缺失**：`TEvent` 中 DoorID 1–6 的门已不在 `TDoor`，筛选下拉框额外提供“门#N（历史）”，列表按 `门#N` 回退显示。
4. **`EmployeeID=0` 事件**：部分事件未写入人员 ID，前端显示“未匹配”，仍可按卡号搜索。
5. **在线状态非实时**：`TControl.Online` 最后更新时间为 2026-05-22，不能代表当前设备连通性。
6. **数据持续增长**：现有门禁软件运行中，约 60.3 万行且每日新增；`TEvent` 的 `EventTime`/`DoorID`/`EventType` 有索引，卡号/姓名 `LIKE '%…%'` 会触发扫描（实测约 0.4–0.6 秒）。
7. **SQL Server 2000 限制**：无 `OFFSET/FETCH`、无 `sys.*` 目录视图；应用使用 `TOP` 子查询分页和 `sysobjects`/`INFORMATION_SCHEMA` 语法。
