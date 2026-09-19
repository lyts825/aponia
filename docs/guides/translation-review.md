# 转译审查与优化记录（2026-09-20）

本次审查覆盖命令文本分类、git/rg/node 参数适配、虚拟路径与策略校验，以及
Shell 执行入口。开始时现有 439 项 Node 测试通过；新增边界用例后复现并修复了
以下问题，最终增加到 451 项。

## 修复内容

| 问题 | 触发方式与修复 |
|---|---|
| 分词改变参数内容 | JavaScript `\s`、`trim()` 把 Unicode 空白当成分隔符或删除尾部数据。现在保留 NBSP、全角空格和转义的尾随空格；服务层也不再把仅含 Unicode 空白的命令当作成功的空操作。 |
| 续行产生空参数 | `rg` 后单独的反斜杠续行曾产生不存在的空 argv。现在续行不启动 token；空引号仍产生合法空参数。首尾空行保留原生快路径，真正的多条命令交给 Shell。 |
| ripgrep 漏翻译路径 | `rg /workspace -e pattern`、路径之后的 `--files`、`-iepattern`、`-if/path` 等形态曾把路径错当 pattern。现在先识别完整选项及其值，再确定位置参数角色，保留决策的原始参数顺序。 |
| Git 路径意图错误 | `git clone -- source destination`、`git worktree add/remove -- path` 曾把写入/创建目标当读取；全局 `-c` 等参数还会错移 clone 的源/目标位置。现在保留分隔符之后的参数角色，并正确消费选项值。只读运行时目录会被拒绝。 |
| 交互 Shell 长脚本失败 | 完整启动脚本原先直接进入 `bash -c` 参数。较大的继承环境或命令体会导致参数截断/启动失败；统一门禁曾复现 `unexpected EOF`。终端现在用短参数 source 临时 bootstrap 文件，保留交互 stdin、状态提交及追踪抑制。正常结束、提前退出和取消都会清理临时脚本。 |

分词规则参考 [Bash 双引号规则](https://www.gnu.org/s/bash/manual/html_node/Double-Quotes.html)
和 [Bash 转义规则](https://www.gnu.org/s/bash/manual/html_node/Escape-Character.html)，
并用本机 Bash 实际执行对照 212 组确定性输入。字面回车在 MSYS 环境存在差异，
因此保守交给 Shell。

## 转译开销

- 分类器合并分词与 Shell 语法识别，使用同一次引号/转义扫描。
- ripgrep 的固定选项集合只初始化一次。
- 挂载匹配复用已规范化的虚拟路径，减少重复规范化。
- 原生适配器复用 `PolicyGate.assertPath()` 本次返回的物理校验结果，去掉第二次
  相同的路径校验。文件系统结果没有新增缓存；链接改指向和悬空链接仍逐次检查，
  `passed` / `best-effort` / `not-applicable` 决策保持准确。

同机测量：Windows x64（10.0.26200）、Node 24.15.0、Intel Core i9-14900HX，
development Runtime；每项预热 5 批、采样 30 批，基线与最终复测均在测试负载结束后运行。

| 场景 | 每批工作量 | 优化前 p50 / p95（ms） | 优化后 p50 / p95（ms） | p50 降幅 |
|---|---|---:|---:|---:|
| 命令分类 | 5000 条，5 种输入 | 31.34 / 37.85 | 17.86 / 19.41 | 43.0% |
| trusted 路径适配 | 100 条 × 32 路径 | 9.74 / 13.13 | 8.51 / 14.36 | 12.7% |
| workspace-guard 路径适配 | 10 条 × 32 路径 | 476.99 / 499.77 | 228.23 / 241.22 | 52.2% |

这些是**转译阶段的批次耗时**，含结果验证，不含目标进程启动和运行。
trusted 场景的 p95 存在反向波动，不据此承诺尾延迟收益。机器负载、JIT 和文件系统
缓存会影响结果；复现命令与预算定义见[性能指南](performance.md)。

## 验证与证据

`npm run verify` 通过：451/451 Node 测试、21/21 Rust 测试，均无跳过；源码格式、
Rust fmt、Clippy、release 构建通过。回归覆盖真实 Node/ripgrep/Git 执行、Bash
分词对照、链接改指向、悬空链接、只读路径拒绝、长终端脚本、stdin、提前退出与取消清理。

Windows 全量/集成测试文件并发限制为 4，避免高核数机器同时启动大量共享 MSYS
安装的夹具；EOF 成功路径测试使用运行时默认期限。专门的并发、超时、取消和跨进程
互斥用例继续执行，运行时本身的容量配置仍由独立配置管理。

本地原始证据（`artifacts/` 为 Git 忽略的生成目录）：

- `review-baseline-tests.log`：修改前 439 项测试。
- `review-reproductions.log`：新增用例在旧实现上的失败结果。
- `review-verification-diagnostic.log`：终端脚本截断的错误输出。
- `review-verification-final.log`：最终完整门禁。
- `review-before-{classify,trusted,guard}.json` 与 `review-after-{classify,trusted,guard}.json`：
  原始性能样本、机器信息、批次吞吐量和基线对比结果。
- `review-runtime-budgets.json`：现有冷/热启动与输出缓冲性能预算烟测。

## 第二轮性能优化（基线：1bdd7b5）

CPU 采样显示，受保护路径转译主要消耗在 `realpath`、`lstat` 与存在性查询。
本轮减少重复查询与字符串分配，保持路径策略和 Shell 回退规则：

- 无引号、转义或 Shell 特殊字符的命令直接按空格/Tab 切分；其余命令继续扫描，
  用连续文本片段替代逐字拼接。
- 已规范化的虚拟路径直接返回；反斜杠、重复斜杠、点段与根越界继续完整检查。
- 物理路径 `realpath` 成功即可确认该次解析时目标存在，省去前置 `lstat` 和
  后置 `exists`；失败时仍用 `lstat` 寻找现存祖先，拒绝悬空链接。
  每次调用都会重新解析目标和**全部**允许根，后面的悬空根仍会拒绝访问，
  不引入文件系统缓存。

沿用前述 Windows / Node / CPU 环境、5 次预热及 30 次采样，以下为整批耗时，
包含结果验证、不含进程启动。分类每批 5000 条；trusted 每批 100 条 × 32 路径。

| 场景 | 优化前 p50 / p95（ms） | 优化后 p50 / p95（ms） | p50 降幅 |
|---|---:|---:|---:|
| 原有混合命令分类语料 | 17.06 / 18.17 | 2.59 / 2.86 | 84.8% |
| 引号与 Shell 语法语料 | 16.89 / 18.17 | 15.36 / 17.15 | 9.1% |
| trusted 路径适配 | 7.88 / 9.01 | 5.86 / 6.15 | 25.6% |

文件系统场景的独立测量中，已有路径的 p50 从 228.14 ms 降到 155.89 ms，
但 p95 从 252.41 ms 升到 309.15 ms，存在明显波动。因此追加同进程、同文件和
同允许根的交替对照：新旧实现各预热 5 批，测量 30 对样本，每对交换运行顺序，
每批 10 条 × 32 路径。两套适配器、挂载表及策略门分别使用各自版本的实现。

| 受保护路径交替对照 | 优化前 p50 / p95（ms） | 优化后 p50 / p95（ms） | p50 降幅 |
|---|---:|---:|---:|
| 已存在文件 | 363.59 / 447.79 | 249.82 / 292.73 | 31.3% |
| 文件和父目录尚不存在 | 393.17 / 486.87 | 324.06 / 408.07 | 17.6% |

不同轮次的绝对耗时波动较大；以上仅说明本机这些转译负载的收益，不代表端到端
延迟或所有文件系统的表现。新增 `translate.classify-shell` 和
`translate.rg-workspace-guard-missing` 基准可持续检查扫描器和祖先查找的开销。

新增回归覆盖长命令尾部 Shell 语法、路径规范化边界、文件创建/删除后的结果变化、
允许根链接改指向，以及已匹配根之后的悬空根拒绝。另以固定种子对照提交版本：
50,000 组命令分类/分词、50,000 组虚拟路径、4,800 组物理路径检查结果一致。

本轮原始记录位于忽略目录 `artifacts/`：`perf2-before-*.json`、
`perf2-after-*.json`、`perf2-paired.json`、`perf2-differential.log`，
CPU 采样为 `perf2-before-guard.cpuprofile`。首次完整测试的 455 项中，一项因 MSYS
共享 `/tmp` 挂载冲突失败（`perf2-verification.log`）；该文件单独复跑 4/4 通过
（`perf2-isolated-recheck.log`）。随后 `npm run verify` 完整通过：455/455 Node 测试、
21/21 Rust 测试，源码格式、Rust fmt、Clippy 与 release 构建通过。完整记录为
`perf2-verification-final.log`。5 项转译基准的绝对预算与基线检查均通过；另以 7 次
采样完成 14 项运行时性能预算烟测，全部通过，记录为 `perf2-runtime-budgets.json`。
