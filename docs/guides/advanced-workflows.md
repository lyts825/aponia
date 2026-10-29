# 工作流、自动化与开发工具

本页的八组能力可通过 CLI / HTTP / GUI 使用；插件发布工具使用 CLI。
项目任务清单位于工作区的 `.posixloom/tasks.json`，完整示例见
`examples/advanced-tasks.json`。HTTP 路径统一以 `/api/v1` 开头。

## 并行工作流与结果缓存

任务支持可选 `workflow`：

```json
{
  "maxParallel": 2,
  "failFast": false,
  "checkpointEnvKeys": ["BUILD_MODE"],
  "recoveryInputs": ["/workspace/package.json"],
  "reports": [{"path":"/workspace/test-results.xml","format":"junit"}]
}
```

- 默认并发数为 1，保留现有串行执行方式；允许 1–16。声明 `dependsOn`
  的步骤等待前置步骤结束，省略依赖表示独立步骤。并行任务的每个步骤必须使用
  `statePolicy: "isolated"`。同一物理 MSYS 安装的 Shell 命令仍遵守原有互斥规则。
- `when` 可为 `success`（默认）、`failure`、`always`。失败分支在依赖未成功时执行；
  清理步骤可使用 `always` 并显式声明依赖。无依赖的失败／清理步骤等待普通步骤结束。
  取消会停止整个任务，不再启动清理步骤。
- `failFast` 默认 true：失败后不再启动普通步骤，已运行的并行步骤可以结束；
  失败分支和清理步骤仍可执行。false 允许其他独立步骤继续。
- 调度阶段的日志／元数据写入失败会取消并等待正在执行的步骤，保留原始故障；
  所有步骤释放执行资源后，任务才进入终态并释放会话租约。
- GUI 的执行详情显示依赖连线、状态、耗时、尝试次数、条件和缓存命中来源；
  “下个失败步骤”定位步骤并填写日志筛选条件。

对可重复的步骤显式声明缓存：

```json
{
  "id": "build",
  "input": {"kind":"argv","argv":["node","build.js"]},
  "statePolicy": "isolated",
  "cache": {
    "inputs": ["/workspace/build.js", "/workspace/source.txt"],
    "outputs": ["/workspace/dist.txt"]
  }
}
```

缓存键包含命令、工作目录、会话环境与环境增量、运行时快照、工作区和输入内容哈希。
命中前重新验证所有输出文件；文件缺失或改变会重新执行。输入在执行期间改变也不会
写入缓存。输入／输出必须是显式虚拟文件路径，单次总大小不超过 128 MiB，拒绝链接。
哈希读取以打开时的文件大小为界，额外读取至多一个字节检查增长；检测到大小或时间戳
变化会返回 `WORKFLOW_INPUT_CHANGED`，持续追加的文件不会让读取无限延长。
缓存不复制文件，也不重放旧 stdout；命中以 `cached` 步骤事件表示。
带 `secretRefs` 的步骤不接受缓存。
请列全决定结果的文件；远程服务状态等未声明依赖不会自动进入缓存键。
缓存索引跟随任务历史保留期，重启后仍可用。

`posixloom cache clear` 或 `DELETE /cache` 清除已结束任务的缓存索引，保留产物。
无缓存索引的记录不会重写。每条任务记录写盘成功后才更新内存索引；写入失败时，
该记录保留原索引并返回错误，之前已成功清理的记录继续生效，可再次调用完成清理。
关闭后的任务管理器拒绝清理，避免在存储所有权转移后写回旧记录。

## 跨重启恢复

每个任务保存初始检查点，并在成功步骤后更新 cwd、选定环境和文件指纹。
`checkpointEnvKeys` 默认空；只接受非敏感、可变的环境键，值保存在本地任务元数据中。
密钥应通过 `secretRefs` 注入，不进入恢复检查点。
`recoveryInputs` 明确列出恢复时需要检查的源文件。

```powershell
posixloom job recovery <jobId>
posixloom job resume <jobId>
# 检查变化后，显式接受当前工作区或运行时：
posixloom job resume <jobId> --accept-changes
```

`GET /jobs/{id}/recovery` 返回未完成步骤、检查点摘要和变化列表。
`POST /jobs/{id}/resume` 默认创建新会话；可传 `sessionId` 使用指定会话。
运行时／工作区／声明文件发生变化时返回 `JOB_RECOVERY_CHANGED`；
确认后传 `{"acceptChanges":true}`。GUI 会展示变化再确认。
旧记录没有检查点时也要求显式接受，并使用当前默认会话环境。

恢复只重新执行未成功的步骤；完成的步骤不会重复。不会还原进程内存、Shell
函数或文件内容；失败步骤的部分文件写入仍然存在，因此步骤应能安全重试。

## 密钥管理与输出脱敏

宿主可以继续通过 `POSIXLOOM_SECRET_<REF>` 提供密钥，也可以使用 AES-256-GCM 加密库。
同名引用优先读取密钥库。加密主密钥不与数据一起存储：

```powershell
posixloom secret keygen
# 把返回的 key 保存在自己的密钥管理系统，在服务进程环境配置：
$env:POSIXLOOM_VAULT_KEY = "<32-byte Base64 key>"
posixloom serve --http

# 另一个终端；文件内容作为密钥值，保留原有换行：
posixloom secret set deploy-token --request secret-value.txt
posixloom secret list
posixloom secret delete deploy-token
```

GUI 的“触发器与密钥”支持保存、覆盖和删除；不回显已保存值。
API：`GET /secrets` 只列名称及更新时间；
`PUT /secrets/{reference}` 接收 `{"value":"..."}`；
`DELETE /secrets/{reference}` 删除。最多 256 项，每项不超过 32 KiB。
密钥库位于 DataRoot 的 `secrets/vault.json`；失去主密钥后无法解密旧值。

任务日志、日志产物、事件流和 HTTP 单命令结果会对本次注入的密钥值做字面脱敏，
包括跨 stdout/stderr 数据块拆开的值；两个输出流独立处理。引用注入强制隔离会话。
变换、编码后的密钥和显式归档的任意文件内容不在字面脱敏范围内。
不要把密钥写入命令文本或任务清单的 `envDelta`。

## 历史检索和日志定位

```powershell
posixloom job list --taskId tests --status failed --q build --limit 20
posixloom job list --from 2026-09-01T00:00:00Z --to 2026-09-30T23:59:59Z
posixloom job search <jobId> --q "assertion" --stepId tests --stream stderr
```

`GET /jobs` 接受 `sessionId/taskId/q/status/from/to/limit/cursor/view`；
返回 `jobs/total/nextCursor`。默认每页 50 条、最多 200，按创建时间和 ID 倒序。
`view=full` 是兼容默认值；`view=summary` 仅返回身份、标签、状态、时间、日志字节数、
步骤总数／完成数与 `hasCommand`，不包含步骤正文、检查点、产物或报告。
两种视图共用筛选和游标。GUI 在服务器提供 `job-summary-v1` 时请求摘要，打开详情、
载入命令和比较产物时才读取所需的完整记录；旧服务器继续使用完整列表。
`GET /jobs/{id}/search` 接受 `q/stepId/stream/after/limit`。
搜索是区分大小写的字面文本匹配，支持跨日志块和 UTF-8 字节边界；
每个命中返回事件序号和上下文摘要。每次向前扫描最多约 8 MiB 原始输出字节
（按完整事件计数，未命中步骤／流筛选的输出也占用预算），通过 `nextSequence` 继续。
另回看最多 256 个事件来重建跨块解码状态；这部分不占向前扫描预算，游标不会倒退。
即使本页没有命中，只要 `hasMore` 为真就应继续翻页。
GUI 提供时间、任务、状态筛选、分页和日志上下文。

## 定时与文件触发器

```json
{
  "trigger": {
    "id": "check-source",
    "taskId": "tests",
    "parameters": {},
    "kind": "watch",
    "paths": ["/workspace/source.txt"],
    "debounceMs": 1000,
    "overlap": "queue-one",
    "enabled": true
  }
}
```

间隔触发使用 `"kind":"interval","everyMs":300000`，省略 `paths`。
最小间隔为 1 秒；文件监视每 500ms 发起一轮检查，不递归展开目录。内容哈希在单个
可复用工作线程中执行，同轮重叠文件共享结果，跨轮重新读取内容。每轮在已扫描
256 MiB 或经过 100ms 后停止接受新的文件组，已开始的触发器扫描会完成；下一轮
从尚未扫描的触发器继续，因此这些预算不是严格的单次耗时上限。每个触发器仍受
128 MiB 文件总量限制。普通文件写入与扫描重叠时延后重试，不自动暂停触发器；
路径、链接、权限和配置错误仍会记录并暂停。服务关闭会取消尚未完成的扫描等待，并释放工作线程。
防抖范围 100–60000ms；连续变更重新计时。
同一触发器只运行一个任务；`overlap` 可为 `skip` 或 `queue-one`（最多合并一次）。
不同触发器仍受任务、进程和存储配额限制。

```powershell
posixloom trigger preview --request trigger.json
posixloom trigger save --request trigger.json
posixloom trigger list
posixloom trigger pause check-source
posixloom trigger resume check-source
posixloom trigger run check-source
posixloom trigger delete check-source
```

API 对应 `GET/POST /triggers`、`POST /triggers/{id}/pause|resume|run`、
`DELETE /triggers/{id}`。需要审批的任务先向 `POST /approvals` 提交
`{"trigger":{...}}`，审核返回的完整任务后把 `approvalToken` 放入保存请求。
令牌绑定触发器配置、参数和解析后的任务。任务清单改变后自动暂停，
必须再次审核保存；普通“启用”不会跳过该检查。

触发器只有在 HTTP 服务运行期间执行。重启保留配置、暂停状态、上次任务和下一次时间。
保存、暂停和删除在原子写入成功后才对运行中的调度器生效；写入失败保留上次成功保存
的配置，并向调用方报告错误。失败的更新不会污染后续保存，也不会阻断服务关闭。
停机错过的间隔合并为一次，不逐次补跑；文件触发器重启后建立新基线。
运行错误会在触发器列表显示；已提交任务保留通常的任务历史。

## 结构化测试报告

在 `workflow.reports` 声明报告文件，支持 JUnit XML 或以下 JSON：

```json
{"tests":[{"name":"adds numbers","suite":"math","status":"passed","durationMs":12}]}
```

`status` 为 `passed/failed/skipped`，失败可带 `message`。
报告自动加入产物，失败命令仍尝试收集。JUnit 不加载 DTD 或外部实体。
每文件最多 1 MiB / 10000 用例，每任务最多 16 个报告；聚合覆盖所有用例，
元数据最多保留每报告 50 条明细，失败优先，完整明细可下载原始产物。
报告解析错误记录在 `reportErrors`，原命令的退出结果保留。
报告统计不会覆盖进程退出码；测试工具应在失败时返回非零。

`GET /jobs/{id}/reports` 返回统计与失败详情，`GET /reports?taskId=tests`
返回最近 100 次有报告的运行（含通过／失败数和耗时）。
CLI：`posixloom job reports <id>`、`posixloom report --taskId tests`。
GUI 展示用例失败信息、通过率、耗时及历史对照表。

## 插件测试和发布

命令包预览、fixture 测试、签名打包和版本锁见 [插件指南](plugins.md#开发测试与发布包)。
