# 性能与资源边界

## 重复运行的基线

本页命令依赖本地性能脚本与预算文件，它们不纳入 Git。准备方式见[开发指南](development.md)。
从仓库根目录执行，使用临时 DataRoot/Workspace，不修改用户配置：

~~~powershell
npm run benchmark:check
npm run benchmark -- --samples 30 --warmup 3 --output artifacts/benchmark.json
npm run benchmark -- --samples 30 --baseline artifacts/benchmark.json --output artifacts/benchmark-next.json
npm run benchmark -- --extended --samples 7 --output artifacts/benchmark-load.json
~~~

默认每项预热 3 次、测量 30 次，报告 p50、p95、按运行顺序保留的原始样本及
Node/CPU/OS/Runtime 信息。schemaVersion 2 明确区分三种入口：`cold.*` 直接通过
Node 启动 CLI；`launcher.*` 从公开 EXE 入口开始，包含 Launcher 的完整性校验；
`warm.*` 复用同一 Runtime 和 Service。`warm.initialize` 包含创建及关闭实例。
`warm.shell` 为 isolated，`warm.shell-cwd-env` 还验证状态提交。默认关闭自动更新和日志落盘，
因此这些数字不包含下载或持续审计的成本。

`--case cold.shell` 可以单独定位一个场景。`--run-root <package>` 可针对组装包测量；
脚本从候选包自身加载所有 Runtime、Service、HTTP 模块和相对资源。请用该包内
的 Node 执行脚本；发布模式发现 Node 可执行文件不一致时会拒绝测量。
报告记录实际 Node 路径、模块根目录、Launcher 路径和候选 SHA256SUMS 文件摘要。
脚本在检测到执行
失败时会中止，不能把错误路径当作更快的成功路径。

`--extended` 增加 8 命令并发、真实进程/Host 的 64 MiB 输出、HTTP NDJSON 的
64 MiB 输出以及每次读取延迟 2ms 的 1 MiB 客户端场景；后者只测延迟读取，
不保证耗尽网络缓冲区或触发子进程背压。也可通过
`--case load.http-output-64mib` 单独测量。输出场景检查实际字节数和完成事件，
并记录吞吐量与从请求开始计时的 `requestFirstByteMs`。进程输出场景另有从后端
进入计时的 `processFirstByteMs`，两者起点不同。RSS 每 10ms 采样，CPU 为 Node benchmark 进程用量，
两者不包含子进程，也不能当作整个进程树的精确峰值。进程冷启动不等于磁盘冷缓存。

`benchmarks/budgets.json` 是开发/发布两种配置的宽松 p95 回归门禁，不是性能承诺。
本地 `--extended` 开发配置门禁包含资源微基准、真实 HTTP 输出和下述工作台负载。
Windows CI 只执行源码、构建与包检查，不再执行这些本地性能材料。7 次样本的
p95 等于样本最大值，只用于烟测；做性能结论时使用 30 次以上并检查原始分布。
schemaVersion 1 基线因测量方法不同不能直接用于自动比较。更精细的比较使用同机基线：
默认 p50 允许增幅为 `max(5ms, 25%)`，可用 `--max-regression 0.15` 调整。
比较要求 CPU、平台、架构、Node 大版本和 Runtime 模式一致；温度、后台扫描、
磁盘缓存等仍会带来噪声。不要用不同机器或冷/热混合样本宣称收益。

## 快路径评估

命令转译可单独测量（先执行 `npm run build`）：

~~~powershell
node scripts/benchmark.mjs --case translate.classify --samples 30 --warmup 5 --check --output artifacts/translate-classify.json
node scripts/benchmark.mjs --case translate.classify-shell --samples 30 --warmup 5 --check --output artifacts/translate-classify-shell.json
node scripts/benchmark.mjs --case translate.rg-trusted --samples 30 --warmup 5 --check --output artifacts/translate-trusted.json
node scripts/benchmark.mjs --case translate.rg-workspace-guard --samples 30 --warmup 5 --check --output artifacts/translate-guard.json
node scripts/benchmark.mjs --case translate.rg-workspace-guard-missing --samples 30 --warmup 5 --check --output artifacts/translate-guard-missing.json
~~~

这些场景也包含在 `--extended` 中。分类场景每个样本运行 5000 条命令（5 种输入，
含 32 路径的长命令）；路径场景每条命令含 32 个实际存在的文件，trusted 每个样本
运行 100 条，workspace-guard 运行 10 条。p50/p95 是**整批毫秒数**，
`observations.commandsPerSecond` 为相应吞吐量。测量包含结果检查，不包含启动进程；
不能把转译阶段的降幅当作命令端到端延迟降幅。

`translate.classify-shell` 每批同样运行 5000 条命令，混合引号、变量展开、管道、
显式 Shell 和末尾带引号的长命令，检查扫描器回退路径的开销。
`translate.rg-workspace-guard-missing` 每批运行 10 条 × 32 路径，目标文件及其
父目录尚不存在，验证祖先检查返回 `best-effort`，防止只优化已有文件的场景。

分类器对不含特殊字符的命令直接按空格、Tab 分词，其余输入在同一次扫描中处理
引号、转义和 Shell 语法，按片段切取普通文本，减少逐字拼接。Unicode 空白、
空引号和转义的尾随空格保持原义，字面回车保守回退到 Shell。规范虚拟路径无需
重新拆段拼接；反斜杠、重复分隔符与点段继续经过完整规范化和越界检查。

适配器复用策略门本次调用的物理校验结果；`realpath` 成功时也复用其存在性结论，
省去前后的 `lstat` / `exists` 查询。解析失败才执行祖先查找；悬空链接仍会拒绝。
每个目标和全部允许根仍逐次解析，没有新增文件系统缓存；链接改指向、悬空根和
运行时只读检查继续生效。

默认仍只有经过适配的 git、rg、node 原生快路径。开发模式的 PATH 发现直接访问
文件系统，不再启动 where.exe/which；正向缓存 2 秒、负向缓存 250 毫秒、最多
256 项，PATH/PATHEXT/cwd 变化会改变缓存键。发布模式仍使用 Runtime 内固定入口，
不会因为性能优化放宽完整性校验或宿主 PATH 回退。

启用本地诊断后评估下一批候选：

~~~json
{
  "observability": {
    "writeTraceFile": true,
    "collectCommandNames": true
  }
}
~~~

~~~powershell
posixloom trace summary --limit 1000 --json
~~~

HTTP 使用 `/api/v1/traces/summary?limit=1000`，stdio 使用 `trace.summary`。
报告给出样本量、原生命中率、阶段延迟、失败阶段与未命中注册表的简单命令名称。
命令名默认不采集；即使开启也不记录参数、脚本内容、环境值或绝对路径。

候选按样本中的累计执行时间排序。该时间包含命令本身的工作，**不是可节省的
Shell 启动时间**。先取得代表性真实负载，检查命令是否是 Shell builtin、
参数/路径语义和兼容性，再写适配器与等价性语料。不要仅因合成测试出现某个名称
就扩大默认注册表。

## 时延字段

`runtime info --json` 的 `initializationTimings` 包括配置、插件、注册表、manifest
和初始化总耗时（不含此前 Node 模块加载）。每条服务级执行/预览 trace 记录：

- `validateMs`、`queueMs`：请求校验、等候执行容量；
- `prepareMs`：准备总耗时，内部包含 integrityPre、policy、classify、resolve、
  plan、planValidate 与生命周期 hook；
- `executeMs`：后端总耗时；原生后端另有 spawn、firstByte、exit、processTotal；
- `integrityPostMs`、`stateCommitMs`：复验与结果/状态提交。

阶段值使用单调时钟；缺失表示没有进入该阶段，不表示耗时为零。父子阶段存在重叠，
不能相加。预检、策略、插件与入队失败也会留下 trace，不再只记录启动成功的进程。

## 内存和磁盘

输出收集器的配置值是保留上限。头部缓冲随实际输出按几何级数增长；收到超过
头部上限的数据时才创建尾部环形缓冲。尾部一旦存在就保持固定容量，避免持续
大输出反复扩容；组装最终结果时只复制一次头尾片段。小输出不会预留整个上限。

HTTP 幂等回执在最早到期时间之前跳过全表过期扫描。命令完成时先回收过期回执
的字节，再决定是否保存新结果；活跃请求仍受保护，超大结果仍保留禁止重执行的记录。
Native Host 的 Base64 输出以解码/重编码严格相等验证规范形式，避免大帧正则栈溢出。

这些资源处理阶段可独立测量（先 `npm run build`，也纳入 `--extended`）：

~~~powershell
node scripts/benchmark.mjs --case resource.output-small --samples 30 --warmup 5 --check --output artifacts/resource-small.json
node scripts/benchmark.mjs --case resource.idempotency-replay --samples 30 --warmup 5 --check --output artifacts/resource-replay.json
node scripts/benchmark.mjs --case resource.native-base64 --samples 30 --warmup 5 --check --output artifacts/resource-base64.json
node scripts/benchmark.mjs --case resource.secret-redaction-dense --samples 30 --warmup 5 --check --output artifacts/resource-redaction-dense.json
node scripts/benchmark.mjs --case resource.secret-redaction-plain --samples 30 --warmup 5 --check --output artifacts/resource-redaction-plain.json
node scripts/benchmark.mjs --case resource.job-history --samples 30 --warmup 5 --check --output artifacts/resource-job-history.json
node scripts/benchmark.mjs --case resource.cache-clear --samples 30 --warmup 5 --check --output artifacts/resource-cache-clear.json
node scripts/benchmark.mjs --case resource.state-json --samples 30 --warmup 5 --check --output artifacts/resource-state-json.json
~~~

每批分别测量 32 个同时保留的 1 KiB 输出（各配置 8 MiB 上限）、1024 项满表中的
1024 次回执重放，以及 128 个 64 KiB Native 输出事件。测量包含内容检查，不含
进程启动或传输；不要据此推算 HTTP 或命令的整体延迟。`buffer.output-64mib`
继续覆盖持续大输出的头尾截断，资源审查结果见[本轮记录](runtime-efficiency-review.md)。

脱敏场景每批处理 4 份输出，每份配置 16 个字面密钥并分两块输入，再排空尾部。
`dense` 每份 60,000 字节、包含 10,000 次命中；`plain` 每份 64 KiB、没有命中。
两者都校验完整输出。实现为每个密钥保留本次缓冲中的下一处匹配位置，已确认不存在
或尚未到达的匹配无需在每次替换后重扫；替换标记也复用同一缓冲。跨块尾部仍由脱敏器
持有，维持从左到右、同位置最长匹配的语义。此微基准只衡量脱敏阶段，不代表任务整体加速。

历史查询在内部记录上筛选和排序，只深复制返回页中的记录，避免为每次小页请求复制
全部历史的步骤、报告和产物。返回值仍与内部状态隔离；调用方修改嵌套字段不会影响
后续查询。`resource.job-history` 预先通过公开接口创建并取消 128 个任务，每个含
128 个步骤；测量每批 8 次、每页 5 条记录的查询。创建夹具和磁盘写入不计入样本，
测量包含页大小、总数和状态校验，不包含 HTTP 传输。

`resource.cache-clear` 使用相同的 128 条历史夹具，每个样本执行一次空缓存清理，
校验清理数量为零；避免为没有缓存索引的任务重写元数据。此场景只衡量无变更的
遍历路径，有缓存条目时仍需逐条原子写盘，不能套用该场景的耗时。

状态文件读取按已观察到的文件大小分配缓冲，文件增长时才按几何级数扩容，仍最多
读取容量上限加一个检测字节，并严格校验 UTF-8。`resource.state-json` 每批顺序
读取 32 次 1012 字节 JSON，配置上限为 4 MiB；包含文件打开、读取、关闭、解析和
内容检查，不包含事务锁、写入或服务传输。小文件无需预分配整个容量上限。

Windows 下同一 MSYS 安装、同一用户的挂载表由 DLL 共享，one-shot Bash 本身
并不隔离挂载。Native Host 对这类 Shell、同一安装的原生 Git，以及与 MSYS/Cygwin
DLL 相邻的原生命令使用跨进程命名互斥量，从启动前保持到整个 Job 的后代进程退出。
原生 Git 的 alias、hook 和本地传输也可能启动 MSYS 子进程，因此同样需要协调。
等待期间支持取消，且计入命令超时。Node、ripgrep 等不使用该安装的原生命令继续按
全局/客户端并发配置执行，不同物理 MSYS 安装也互不阻塞。

Host 崩溃后会清理并关闭旧的命名 Job，确认创建了全新对象后才启动下一条命令。
旧 Job 的活动进程数归零不代表 Windows 已完成对象终止，直接复用仍可能在
加入新进程时失败，参见 [AssignProcessToJobObject 的终止状态约束](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-assignprocesstojobobject)。
恢复等待有上限，并再次检查取消和请求期限。

Windows Shell 和上述原生命令要求带 `shell-namespace-v1` 能力的 Native Host；旧 Host
不会收到待执行命令。Node 回退无法可靠追踪 MSYS fork/exec 改变的父进程链，因此
不用于这些命令。互斥只协调 PosixLoom 自己识别并管理的执行；若外部长期运行的
Git Bash/MSYS 进程使固定 `/tmp` 不符合当前 Runtime，启动会明确失败。应关闭
使用同一安装的外部 Shell，或使用完整包内独立的 MSYS 安装。

实现依据见 MSYS2 的 [共享 mountinfo 定义](https://github.com/msys2/msys2-runtime/blob/master/winsup/cygwin/shared_info.h)、
[按用户/安装共享映射](https://github.com/msys2/msys2-runtime/blob/master/winsup/cygwin/shared.cc) 与
[usertemp 挂载实现](https://github.com/msys2/msys2-runtime/blob/master/winsup/cygwin/mount.cc)。

一个 Runtime 的所有 Service/HTTP/stdio 共用执行调度器、trace 环形缓冲。
默认最多 8 个执行槽、每客户端 4 个，等待队列 128 个、每客户端 32 个。
同会话 cwd-env 等待不占用执行槽，并按进入调度器的顺序执行，包括不同客户端
提交的请求。客户端限额阻塞会话的首个请求时，后续请求仍需等待；其他会话可继续
使用空闲执行槽。isolated 执行也持有会话租约。
容量和超时含义见[配置指南](configuration.md)。

输出用固定容量头尾环形缓冲，帧解码按报文长度一次分配并线性拷贝分片，避免
每块 Buffer.concat 引起重复复制。确定性随机测试覆盖分片、Unicode、非法长度、
无效 UTF-8、截断和头尾保留等边界。

trace 默认保存最近 5000 条。落盘启用后按批次异步写入，默认队列 1 MiB、
100ms 刷盘、每文件 10 MiB，保留当前文件及 3 个历史文件。IO 失败或队列满只增加
诊断计数，不改变已执行命令的结果。它是尽力诊断，不是事务审计日志。
同进程的同路径写入串行化；多个独立进程应使用独立 DataRoot，或外接集中日志系统。

## 工作台响应性与发布校验

以下场景均纳入本地 `--extended` 门禁，也可单独运行：

~~~powershell
node scripts/benchmark.mjs --case load.job-output-8mib --samples 30 --warmup 3 --check --output artifacts/job-output.json
node scripts/benchmark.mjs --case load.job-cancel-output --samples 30 --warmup 3 --check --output artifacts/job-cancel.json
node scripts/benchmark.mjs --case load.watchers-shared-32mib --samples 30 --warmup 3 --check --output artifacts/watchers.json
node scripts/benchmark.mjs --case load.job-restore-history --samples 30 --warmup 3 --check --output artifacts/job-restore.json
node scripts/benchmark.mjs --case resource.job-summary --samples 30 --warmup 3 --check --output artifacts/job-summary.json
~~~

后台输出场景运行真实进程，保存 8 MiB 输出后分页读回并核对字节数与序号；取消场景
在读到已保存的首条输出后发起取消，分别记录整个样本耗时和 `cancelResponseMs`。
文件监视场景让八个触发器监视同一个未变化的 32 MiB 文件，校验每轮仅哈希一次、
没有误启动任务。恢复场景重开 72 条历史：64 个取消的 16 步工作流，以及八个各保存
512 KiB 输出的已完成任务。建夹具不计时，恢复、结果核对和关闭计入样本。
摘要查询每批读取八次 50 条摘要，使用与历史查询相同的 128 × 128 步夹具。

每个场景记录 `eventLoopDelayMs`（10ms 分辨率的 p50/p95/max，含定时器调度噪声）。
采样器预备及样本后的让出时间不计入操作耗时。`metricProfiles` 除整体 p95 外检查
主线程延迟、取消响应、待写日志预算和扫描字节数；发布模式保留更宽的完整性校验预算。
输出场景另报告累计 `storageWriteMs` 与追加次数，恢复报告 `restoreMs`。SDK 可通过
`JobManager.storageMetrics()` 和 `TriggerManager.scanMetrics()` 读取相应计数与耗时。

`sampleDiagnostics` 按样本保存时间、CPU 用量、主线程利用率、延迟直方图和 GC 事件；
延迟与 GC 的观察窗口包含操作后的让出周期。后台输出另在 `observations.phases` 中
区分提交、执行和日志回读耗时。需要定位停顿时，添加 `--profile-dir <目录>` 可保存
每场景的 1 ms 主线程 CPU profile，样本的 `startHrtimeUs` / `endHrtimeUs` 可对齐
profile 时间轴。采样会增加开销，对照必须使用相同设置；原有汇总指标和预算保持不变。

日志使用有界异步串行写入和活动句柄复用，错误仍回滚到已提交前缀。历史恢复按块
异步读取，元数据未变化时不重写。日志索引保留每 64 条记录的检查点，并在距上个
检查点累计至少 256 KiB 时为下一条有效记录建立字节索引，减少大输出分页时的重复
读取。查询最多向前探测 64 个序号；新增索引数量受日志字节数约束，恢复时重建相同索引。
文件监听使用可复用工作线程、同轮去重与轮转预算，
不使用跨轮内容缓存，详见[触发器说明](advanced-workflows.md)。

Runtime 文件哈希使用 64 KiB 缓冲，检查读取前后的身份、大小和修改时间。一次目录
校验得到的入口文件哈希同时用于入口与目录摘要比较，路径排序也只生成一次相对路径。
没有跨校验缓存，执行前完整性复验、文件数量检查及链接拒绝继续生效。
`warm.native` 的 observations 包含 `integrityPreSpawnMs`，`warm.initialize` 包含
初始化阶段耗时，便于在真实候选发布包上区分校验与进程启动成本。
