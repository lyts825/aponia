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
