# 运行时缺陷修复记录

日期：2026-09-20。基线：`cd5f00d`。本轮继续检查共享挂载、状态提交、进程输入和
跨平台 Native Host，新增 11 项 Node 回归，并让已有 4 项标准输入测试同时在 Unix 执行。

## 修复内容

| 问题 | 修复与回归 |
|---|---|
| 同一 Git/MSYS 安装下，原生 Git 的 alias、hook 或本地传输会启动 MSYS 子进程。此前只有 Bash 后端持有挂载互斥，Git 子进程可能保留另一个 Runtime 的 `/tmp`，导致后续 Shell 偶发启动失败。 | 按物理 DLL 路径识别 Git 常见安装布局及 DLL 相邻的原生命令，使用与 Bash 相同的 Native Host 命名互斥和进程树清理。回归让 Git alias 保持运行，确认另一个 Runtime 的 Shell 在等待中超时且未执行，释放 Git 后再验证 workspace 和 tmp 内容正确。 |
| StateReport 的整数接受空串、符号、指数和前导零；环境记录缺少最后的 NUL 时仍可能提交部分状态。 | 强制规范十进制和完整的 NUL 记录边界，拒绝空记录。回归确认坏报告不能覆盖已提交的环境变量，同时保留空环境、空变量值和非零业务退出码。 |
| 直接调用进程 API 时，非法或溢出的超时参数可能被 Node 定时器转换成极短等待，且两个后端行为不一致。 | 在创建进程前校验执行、取消宽限和输出排空期限，限制为定时器可表示的整数；两个后端都验证不会在参数错误时启动进程。 |
| 已终止的交互控制器仍接受空输入；过大的输入在检查 64 KiB 上限前先分配副本。 | 先检查终态和字节长度，再复制合法输入。覆盖空字符串、空 Buffer、多字节字符和调用方在排队期间修改原 Buffer。 |
| Unix Native Host 只覆盖请求中的环境项，未清除父进程环境，导致已删除的变量再次传入子进程。 | 创建命令时先清空环境，再写入请求环境。实际子进程验证父进程独有变量缺失、显式变量保留。 |
| Unix stdin 写入失败被忽略，子进程提前退出时仍可报告成功，或关闭 stdin 后继续运行直到超时。 | 观察写入线程的结果，失败时终止进程树并报告 crashed；正常完成也检查写入结果。保留取消和超时终态，验证完整二进制输入及 EOF。 |

另修正了一条仅在 Unix 执行的 Rust 测试：可信目录内的普通文件原本被误断言为
越界；现在验证该文件通过、指向目录外的符号链接明确报越界错误。同步修复 Unix
编译下的信号处理函数转换和未使用控制类型告警，使严格 Clippy 检查通过。

共享挂载冲突使用真实 Git alias 稳定复现：旧实现中 Git 启动的 `sh`/`sleep`
仍存活时，另一个 Runtime 的 Bash 会立即遇到 `/tmp` 不匹配。新增协调后该 Bash
会等待互斥，不会提前接触挂载。状态报告、进程参数、交互输入和 Unix 环境/标准
输入问题也在旧实现上验证了失败，再检查修复后的结果。

## 验证

- Windows `npm run verify` 通过：格式、Rust fmt、Clippy、TypeScript 构建、
  Native Host debug/release 构建；Node 471 项通过、1 项 Unix 专用测试跳过；
  Rust 21/21 通过。新增 Git 协调和缺少 Native Host 的回归均实际执行。
- 同一构建再执行完整 Node 套件，仍为 471 项通过、1 项 Unix 专用测试跳过，
  没有失败；两次完整运行都使用既有文件并发度。
- WSL Ubuntu 执行 Linux musl Native Host：进程、属性和生命周期测试共 57 项，
  46 项通过、11 项 Windows 专用测试跳过；Linux Rust 17/17 通过，Clippy
  `--all-targets -- -D warnings` 通过。Unix 关闭 stdin 后继续运行的回归实际执行。
- 扩展性能预算 26/26 通过，无跳过项：每项预热 2 批、采样 7 批，覆盖转译、
  8 路原生命令并发、64 MiB 进程/HTTP 输出和慢读取。该检查验证绝对 p95 预算，
  未作本轮性能提升的前后对比声明。

Windows 完整门禁保留既有 `--test-concurrency=4`，未增加失败重试或跳过原有
Shell 用例。Linux 二进制由本机 Rust 的 `x86_64-unknown-linux-musl` 目标和
`rust-lld` 交叉构建，复制到 `native/posixloom-host/target/debug/posixloom`，
再用 WSL 的 Node 执行编译后的进程测试。该结果不等于整个产品的 Linux 验证。

~~~powershell
npm run verify
node scripts/run-tests.mjs all
node scripts/benchmark.mjs --extended --samples 7 --warmup 2 --check --output artifacts/bugfix4-runtime-budgets.json
~~~

Linux 的 Node 测试命令（已构建 TypeScript 与对应平台的 Native Host）：

~~~sh
node --test dist/tests/process.test.js dist/tests/process-properties.test.js dist/tests/process-lifecycle.test.js
~~~

## 行为边界与本地证据

Windows 中使用同一 MSYS 安装的原生 Git 现在与 Shell 串行，并要求 Native Host。
Node、ripgrep 等没有使用该安装的原生命令仍支持原有并发和开发模式回退。外部
MSYS 进程、自定义程序另外启动的 MSYS 安装不受此识别和协调保证；包内独立
MSYS 安装仍是与外部 Shell 隔离的方式。详见[性能指南](performance.md)。

原始日志位于 Git 忽略的 `artifacts/`：

- `bugfix4-git-mount-red.log`、`bugfix4-git-coordination-red.log`：旧实现的真实挂载冲突与新回归失败。
- `bugfix4-report-red.log`、`bugfix4-process-red.log`、`bugfix4-linux-red.log`：其余主要缺陷的旧实现复现。
- `bugfix4-verification.log`：Windows 完整门禁。
- `bugfix4-full-recheck.log`：保持原有并发度的第二次完整 Node 套件。
- `bugfix4-linux-process-tests.log`、`bugfix4-linux-rust-tests-final.log`：Linux 实际运行结果。
- `bugfix4-linux-clippy.log`：Linux 严格静态检查。
- `bugfix4-runtime-budgets.json`：26 项性能预算、原始样本与机器信息。

此前几轮遇到的共享 `/tmp` 失败及诊断过程保留在[上一轮记录](runtime-efficiency-review.md)。
