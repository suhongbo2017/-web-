# 门禁数据查询与人员管理

对接现有门禁软件数据库（SQL Server 2000，库 `AXData`）的 Web 查询与维护应用：提供人员、卡片、门/设备、进出记录、报警、权限组、开放时段/节假日、报表统计与 CSV 导出；支持白名单范围内的人员、卡片、部门/职位维护（写 `TEmployee`、`TDeptA`、`TJob`、`TLog`）；并通过旧门禁软件官方 UDP 接口提供有限的门禁数据下发（仅 `DownloadCards` / `DownloadCard` / `Update` 三种数据命令）。

- 不修改旧门禁软件（当前安装路径 `E:\Program Files\access\智能门禁管理系统`）的任何文件、配置或服务，不直接连接或修改门禁控制器；数据下发只经旧软件官方 UDP 接口。
- 不提供开门、关门、锁门、报警等任何控制命令。
- 无 CDN 依赖，前端静态资源本地提供，可离线使用。
- **本仓库不包含任何密码、凭据、token、连接字符串密码或真实 `config.json` / `.env` 内容。**

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [docs/HANDOVER.md](docs/HANDOVER.md) | 交接文档：架构与模块职责、数据流、配置/部署、AccessMain 与 UDP 接口关系、启停与排查、日志、备份回滚、已知限制与风险 |
| [docs/USAGE.md](docs/USAGE.md) | 使用说明：方案 A 导航/布局与交互规则、逐页操作、人员新增默认值/校验、表头排序、搜索分页、批量下发与结果解读 |
| [docs/HTTP_API.md](docs/HTTP_API.md) | HTTP API 明细：白名单接口、字段、状态码、下发与错误日志接口 |
| [docs/SCHEMA.md](docs/SCHEMA.md) | `AXData` 表结构、字段语义、写入边界与历史探查/测试基线 |
| [docs/CONTROLLER_STALE_CARDS_PLAN.md](docs/CONTROLLER_STALE_CARDS_PLAN.md) | R/L 控制器历史残余卡清理调查与方案（仅存档，当前不执行） |

## 功能概览

| 页面 | 主要功能 |
| --- | --- |
| 概览 | 5 项 KPI 卡片（人员数及正常/停用/已删除、卡片数、今日进出条数及最新事件时间、在线控制器数、门启用/总数，其中在线来自库内 `Online` 字段）；近 7 日进出流量趋势图（内联 SVG 柱状图）；系统边界与运维提示；快捷入口；最近 10 条进出记录（可点击打开详情抽屉） |
| 进出记录 | 按时间范围、人员姓名/工号、卡号、门、事件类型筛选；倒序分页；照片列显示库内 `PhotoFileName`；点击行打开详情抽屉查看 `TEvent` 字段；按当前筛选导出 CSV |
| 人员 | 按姓名/工号/卡号、部门、状态搜索分页；新增、编辑、停用/启用、黑名单、软删除；表头三态排序；卡号 24 位范围校验与超范围标签；危险操作使用应用内结构化确认弹窗 |
| 卡片 | 来自 `TEmployee.CardNo`（无独立卡表，一人一卡）；搜索/筛选/排序；换卡/绑卡弹窗、解绑确认（应用内确认弹窗） |
| 报表 | 进出记录按每日/每人/每门汇总；汇总对比图（内联 SVG，按当前分组显示前 12 组）；按时间/人员/卡号/门/事件类型筛选；分页并导出 CSV |
| 报警 | 只读查询 `TAlarm`，按时间/门/报警类型/关键字筛选分页；点击行打开详情抽屉 |
| 权限组 | 只读展示 `TACCESS` 与 `TAccessItems`；点击权限组或门关联行打开详情抽屉查看明细 |
| 时段 / 节假日 | 只读展示 `TDoorTime`（可勾选显示已删除历史时段，显示有效/已删除计数）与 `THoliday` |
| 部门 / 职位 | 维护 `TDeptA`/`TJob`：新增、编辑弹窗、删除前结构化确认（物理删除不可恢复；被引用返回 409）；写 `TLog` |
| 门 / 设备与下发 | 门与控制器列表；UDP 数据下发工作台（状态网格、安全红线提示、仅 `DownloadCards`/`DownloadCard`/`Update` 三种数据命令、无清卡/初始化入口）；单卡下发、全部控制器逐台操作、多卡 × 多控制器批量下发（最多 50 卡 × 10 控制器）；应用内二次确认与逐条结果表 |
| 错误日志 | 页面顶部未筛选汇总卡片（总数/error/warn/client）；诊断日志筛选/分页；点击行展开堆栈与上下文、一键复制详情；导出 CSV；应用内确认后清空；前端测试上报；内存最近 500 条 + `logs/error-YYYY-MM-DD.log`（保留 10 天、单文件 5MB 上限） |

## 界面与交互（方案 A 浅色工业控制台）

- **布局**：浅色背景与白色面板，左侧深色导航栏（桌面 232px，可折叠为 64px 图标栏并记住折叠状态；`<960px` 自动收为 64px 图标栏；`<720px` 收为顶栏汉堡按钮 + 252px 抽屉与遮罩）；顶栏显示面包屑「门禁管理控制台 / 当前页面」与状态胶囊（只读查询保护、白名单写库、UDP 就绪/未启用/账号异常）、「边界说明」按钮。
- **交互**：列表页支持筛选、三态表头排序（升序 → 降序 → 恢复默认）与分页；表格在容器内横向滚动，兼容桌面/平板/手机；所有动态 HTML 已转义。
- **确认与抽屉**：人员停用/启用、黑名单、员工软删除、卡片解绑、部门/职位删除、错误日志清空以及全部 UDP 下发操作均使用应用内结构化确认弹窗（替代浏览器原生 `confirm`/`alert`），展示字段明细与风险提示，取消/关闭不发送写请求；人员编辑、换卡/绑卡、部门/职位编辑使用弹窗或右侧抽屉，进出记录、报警、权限组/门关联使用右侧详情抽屉。
- **Esc 分层关闭**：确认弹窗 → 员工编辑抽屉 → 换卡弹窗 → 部门/职位编辑弹窗 → 新增员工侧滑面板 → 详情抽屉 → 移动端导航抽屉。
- **图表**：概览与报表图表为离线内联 SVG，不依赖任何外部 CDN。

## 技术栈

- Node.js（要求 >= 18）
- Express 4（静态页面 + JSON API）
- `mssql` 11 / tedious（SQL Server 2000，`tdsVersion: "7_1"`、`encrypt:false`、`trustServerCertificate:true`）
- 纯前端 HTML/CSS/JS（`public/`，无框架、无 CDN；方案 A 浅色工业控制台界面与内联 SVG 图表）

## 目录结构

```text
.
├── package.json
├── package-lock.json
├── server.js                  # Express 服务、只读查询 API、CSV 导出、白名单写路由、错误处理
├── lib/
│   ├── db.js                  # 配置加载、连接池、只读 SQL 保护 query()、事务封装
│   ├── card-no.js             # 卡号 24 位范围校验（0..16777215）
│   ├── write-utils.js         # 写模块共用参数解析、日期默认值、TLog 写入
│   ├── employee-write.js      # 人员新增/编辑/软删除/启停/黑名单/卡片变更
│   ├── dict-write.js          # 部门 TDeptA / 职位 TJob 维护
│   ├── control-udp.js         # 旧软件 UDP 客户端、Config.ini 只读解析、端口检测、超时/重试/互斥锁
│   ├── control-download.js    # 三种数据命令与批量下发（只读校验 TEmployee/TControl/TUser）
│   └── error-log.js           # 错误日志脱敏、内存缓冲、按天 JSONL、保留/清空、进程异常钩子
├── public/
│   ├── index.html             # 方案 A 中文界面（11 个页面、侧栏、抽屉、编辑弹窗与确认弹窗）
│   ├── styles.css             # 方案 A 浅色工业控制台样式与响应式布局
│   └── app.js                 # 页面逻辑（筛选、分页、三态排序、SVG 图表、下发确认、错误上报）
├── test/
│   ├── card-range.test.js     # 卡号范围校验单元测试
│   ├── employee-defaults.test.js # 新增员工默认值/表单属性测试
│   ├── employee-create.test.js   # 人员新增集成测试（会写真实数据库，自建后软删清理）
│   ├── control-download.test.js  # 下发接口测试（本地模拟 UDP 18005/18004，只读数据库）
│   └── error-log.test.js      # 错误日志/脱敏/CSV/清空/前端上报测试
├── docs/
│   ├── HANDOVER.md            # 交接文档
│   ├── USAGE.md               # 使用说明
│   ├── HTTP_API.md            # HTTP API 说明
│   ├── SCHEMA.md              # AXData 表结构与写库边界
│   └── CONTROLLER_STALE_CARDS_PLAN.md # R/L 控制器历史残余卡方案（仅存档）
├── config.example.json        # 配置模板（不含真实密码）
├── config.json                # 本机真实配置（已 gitignore，不提交）
├── logs/                      # 运行时错误日志目录（*.log 已 gitignore）
└── README.md
```

## 快速启动

```bash
npm install
copy config.example.json config.json   # Windows；Linux/macOS 用 cp
# 编辑本机 config.json，填写数据库连接等本机配置（不要提交）
node server.js                         # 或 npm start
```

启动后访问：`http://127.0.0.1:8099`。

### 端口与常驻方式

- 默认监听本机 `127.0.0.1:8099`（端口/主机可在 `config.json` 的 `server` 中调整）。
- **当前本机部署**：Windows 计划任务 `AccessControlWeb` 常驻，登录时触发，运行 `E:\Program Files\nodejs\node.exe server.js`，起始目录 `D:\PI\access-control`；管理页面监听 `127.0.0.1:8099`。
- 应用**没有登录鉴权**；除非已评估网络边界，不要改为 `0.0.0.0` 或暴露到不可信网络。
- 启停/排查步骤见 [docs/HANDOVER.md](docs/HANDOVER.md)。

## 配置说明

本机配置放在 `config.json`（从 `config.example.json` 复制，已列入 `.gitignore`；也可用环境变量 `ACCESS_CONFIG` 指定其他路径）。**真实数据库密码只保存在本机配置中，不在仓库、文档或日志中记录。**

| 字段 | 说明 | 示例/默认 |
| --- | --- | --- |
| `server.host` / `server.port` | 监听地址与端口 | `127.0.0.1` / `8099` |
| `database.server` / `port` | SQL Server 地址与端口（当前实例 `.\MJ` TCP `1688`） | `127.0.0.1` / `1688` |
| `database.user` / `password` | 数据库账号与密码（密码仅在本机填写） | 当前部署使用 `sa`；密码不记录在文档中 |
| `database.database` | 数据库名 | `AXData` |
| `database.tdsVersion` | SQL Server 2000 使用 TDS 7.1 | `7_1` |
| `query.defaultPageSize` / `maxPageSize` | 默认/最大每页条数 | `50` / `200` |
| `export.maxRows` | CSV 单次导出上限 | `50000` |
| `control.host` | 旧软件 UDP 控制接口目标地址（不直接连接控制器） | 默认 `127.0.0.1`；当前部署为 `10.10.0.2` |
| `control.port` | 可选：显式覆盖 UDP 端口；未设置时读旧软件 `Config.ini` 的 `[RUNCONFIG] ServerPort`，再缺省用 `8005` | 未设置（当前读取 `Config.ini` 的 `8002`） |
| `control.configIniPath` | 旧软件 `Config.ini` 路径（只读，仅解析 `[RUNCONFIG] ServerPort`） | 代码缺省 `D:\Program Files\access\智能门禁管理系统\Config.ini`；当前部署配置为 `E:\Program Files\access\智能门禁管理系统\Config.ini` |
| `control.bindHost` / `timeoutMs` / `retries` / `retryDelayMs` | 应答接收绑定地址、单次超时、重试次数与间隔 | `0.0.0.0` / `4000` ms / `0` / `200` ms |
| `control.userId` / `userCode` | 可选：指定下发使用的 `TUser` 账号；未设置取 `TUser` 第一行 | 当前库为 `1` / `admin`（仅读 `UserID`/`UserCode`/`UserName`） |
| `errorLog.*` | 错误日志内存条数、文件保留天数、单文件上限、前端上报限流、4xx 记录开关等 | 代码默认值见 `docs/HANDOVER.md`（当前 `config.json` 未覆盖） |

数据下发的测试/运维覆盖环境变量：`ACCESS_CONTROL_PORT`、`ACCESS_CONTROL_HOST`、`ACCESS_CONTROL_BIND_HOST`、`ACCESS_CONTROL_TIMEOUT_MS`、`ACCESS_CONTROL_RETRIES`、`ACCESS_CONTROL_RETRY_DELAY_MS`、`ACCESS_CONTROL_CONFIG_INI`（优先级：环境变量 > `control.port` > `Config.ini [RUNCONFIG] ServerPort` > 默认 `8005`）。错误日志目录可用 `ACCESS_ERROR_LOG_DIR` 覆盖。

## 安全边界与重要提示

1. **数据库以只读查询为主，写操作仅限白名单接口**
   - 读查询由 `lib/db.js` 的 `assertReadOnly()` 限制为单条 `SELECT`，拒绝多语句、SQL 注释及写/管理关键字。
   - 写库仅限人员/卡片/部门/职位维护接口；全部使用固定参数化 SQL、单事务执行并写 `TLog`。其它非 GET/HEAD 方法返回 `405`。
   - 写库前必须先备份 `AXData`（备份/恢复步骤见 [docs/HANDOVER.md](docs/HANDOVER.md)）；不直接改数据库表，不修改旧软件目录下任何文件/配置。
2. **数据下发范围有限且为异步受理**
   - 只实现 `DownloadCards`（向指定控制器下发全部卡）、`DownloadCard`（下发指定卡）、`Update`（更新指定控制器参数）三类数据命令；**不提供开门/关门/锁门/报警等控制**，也不直接连接控制器 IP。
   - 下发是旧软件异步受理：接口/页面成功表示旧软件返回 `Result=-1`，需结合旧软件 `TLog`（如 `Event='下载人员'`）及控制器实际状态核对，不能仅凭请求成功认定已完全同步。
   - 批量下发有二次确认与逐条结果（最多 50 张卡 × 10 台控制器，逐条串行、独立超时）；默认不重试，超时或失败先核查再重试。
   - 本服务只读解析 `Config.ini` 的 `[RUNCONFIG] ServerPort`，不修改/重启 `AccessMain`。当前部署安装路径 `E:\Program Files\access\智能门禁管理系统`，`Config.ini` 的 `ServerPort=8002`，`config.json` 的 `control.host=10.10.0.2`；实际启用状态以 `GET /api/download/status`、代码与当前配置为准。
3. **人员写库与旧软件加载关系（重要）**
   - 通过网页写库新增或修改人员后，旧 `AccessMain` 需要重启才会重新加载人员；旧软件已加载的人员改卡片后可直接下发；`Update` 只更新控制器参数，不重载人员。
   - 本应用不会、也不得自动重启或修改旧软件；是否/何时重启旧软件由负责人按既有流程决定。
4. **卡号 24 位限制与历史老卡号**
   - 门禁卡号仅支持 24 位，有效范围 `0..16777215`；超限卡号会被旧 `AccessMain` 按低 24 位截断，导致单卡下发失败。
   - 网页新增/编辑/换卡已做范围校验（纯数字、≤16777215，重复校验 409）；编辑历史高卡号员工且不改卡号时不会因原值超限阻塞其他字段编辑。
   - 数据库仍存在历史 10 位老卡号/超过 24 位上限的卡号（未在本次文档更新中重新复核数量与现状；既有只读基线见 [docs/CONTROLLER_STALE_CARDS_PLAN.md](docs/CONTROLLER_STALE_CARDS_PLAN.md)）。这些历史卡号在控制器中可能按低 24 位截断/冲突，需单独评估，不在本次文档范围内处理。
5. **R/L 控制器历史残余卡：暂不处理，严禁清卡/初始化**
   - 数据库 `TEmployee` 约 893 行（既有基线），但 R/L 控制器内存在更多历史残余卡。
   - 老板已决定暂不处理；**严禁点击控制器网页“初始化”或清卡表，不得擅自清空/初始化控制器，不得修改或重启旧门禁软件**。详见 [docs/CONTROLLER_STALE_CARDS_PLAN.md](docs/CONTROLLER_STALE_CARDS_PLAN.md)。
6. **安全与凭据**
   - 页面与 API 默认仅监听 `127.0.0.1:8099`，无登录鉴权，仅本机使用；任何能访问该端口的人都可执行白名单写操作与下发操作。
   - 不读取、返回或记录 `TUser.UserPassWord`/人员密码类字段；请求日志不记录请求体；错误日志会脱敏密码/token/Cookie/Authorization/连接串等。
   - 严禁将 `config.json`、`.env`、`logs/` 下的日志、数据库备份、凭据或临时文件提交到仓库；`.gitignore` 已忽略 `config.json`、`.env`、`*.log`（含 `logs/` 错误日志）、`*.local` 等。

## 测试与验证说明

```bash
# 全量测试（注意：employee-create.test.js 会向真实 AXData 创建测试人员并软删清理）
npm test
```

- 不写数据库/不发真实控制命令的安全子集：

```bash
node --test test/card-range.test.js test/employee-defaults.test.js test/error-log.test.js
```

- `test/control-download.test.js` 使用本机临时配置、只读数据库，并绑定本地模拟 UDP `18005/18004`，不触碰真实 `8002/8001`；运行时仍需要本机 `config.json` 提供只读数据库连接，不会下发真实控制器。
- `test/employee-create.test.js` 会真实写库（自建测试记录后软删清理），仅在已备份、确认可写入并获批准时执行；不要在未授权情况下对生产库运行 `npm test`。
- 测试不会向真实控制器或旧软件 UDP 端口发送指令；真实设备下发的实际效果需负责人按环境复核，结合旧软件 `TLog` 与控制器页面验证。

## 已知限制摘要

- 无登录鉴权；默认仅本机访问。
- 不支持批量导入人员；人员/卡片列表无 CSV 导出；进出记录与报表 CSV 单次最多 50000 条/组。
- 数据库为 SQL Server 2000，分页使用 `TOP` 子查询，无 `OFFSET/FETCH`；页码过大时查询较慢。
- 无独立卡片表，卡片即 `TEmployee.CardNo`（一人一卡），唯一性由应用事务校验而非数据库唯一约束。
- 删除人员为软删除（`Deleted=1` 并清空字段），保留空行并可能被后续新增复用；部门/职位无软删除列，仅在未被引用时物理删除。
- 照片文件缺失（仅显示 `PhotoFileName` 文件名/路径）；`THoliday` 当前为空；`Online` 为库内字段而非实时探测。
- 当前本机 `logs/error-*.log` 为运行时诊断日志，已忽略不提交；错误日志清空不可恢复。
- 更完整限制与待办见 [docs/HANDOVER.md](docs/HANDOVER.md)。
