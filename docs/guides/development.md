# 开发指南

本指南说明如何在本地构建、运行和验证 PosixLoom Runtime。所有命令均从仓库根目录执行。

## 环境要求

- Windows 10/11 x64。
- Node.js 22+ 与 npm。
- Rust stable（包含 Cargo 和 rustfmt）。
- 运行 Shell 集成测试时，需要可用的 MSYS2 Bash 或 Git Bash。

Windows Shell、带 MSYS 助手的原生 Git 和与 MSYS/Cygwin DLL 相邻的原生命令要求
已构建的 Native Host（`npm run build:host`）。它通过 Job Object 管理 MSYS
fork/exec 后的后代，并协调同一安装的共享挂载；不能使用
Node/taskkill 回退来提供这些保证。只执行纯模块单元测试仍不要求安装 Bash。

发布包会自带固定版本的 Node、MSYS2、MinGit 和 ripgrep；本地开发可以使用已安装工具，发布流程不会依赖这些回退。

## 初始化与构建

```powershell
npm ci

# 只编译 TypeScript
npm run build

# 只构建 Rust Native Host
npm run build:host

# 同时构建两部分
npm run build:all
```

TypeScript 只编译 `src/`，JavaScript 与 `.d.ts` 声明写入 `dist/src/`。Rust 输出写入 `native/posixloom-host/target/`。两处都已被 Git 忽略，生产构建不依赖本地测试材料。

## 运行 CLI

兼容 CLI 名称仍为 `posixloom`：

```powershell
# 运行时诊断
npm run doctor

# 精确 argv 模式
npm run posixloom -- exec -- rg --version
npm run posixloom -- exec -- node -p 'process.platform'

# 覆盖虚拟工作目录
npm run posixloom -- exec --cwd /workspace -- rg TODO src

# 预览完整计划，不创建目标进程
npm run posixloom -- explain --json exec -- rg TODO /workspace/src

# 只读部署诊断
npm run posixloom -- config validate
npm run posixloom -- runtime info
npm run posixloom -- trace list --limit 50
```

直接运行编译产物也可以跳过 npm 包装：

```powershell
node dist/src/cli/main.js runtime doctor
node dist/src/cli/main.js exec -- git --version
```

Native Host launcher 构建成功后可这样调用：

```powershell
native\posixloom-host\target\debug\posixloom.exe runtime doctor
```

便携包中的顶层 `posixloom.exe` 使用相同的公开命令语法，所有命令均经过 launcher 完整性校验。既有 `posixloom.exe launch ...` 调用继续兼容。

## Shell 与会话

开发模式下可通过 `POSIXLOOM_BASH` 指定 Bash。发布包会自动选择 Runtime 内置 Bash。

```powershell
$env:POSIXLOOM_BASH = 'C:\Program Files\Git\usr\bin\bash.exe'

npm run posixloom -- shell -c 'printf "%s\n" "hello" | grep hello'

# 避免 PowerShell 对嵌套引号进行二次处理
'printf "%s\n" "hello from stdin"' | npm run posixloom -- shell --stdin

# 同一 Session 中保留 cwd 和 exported env
@'
cd /workspace/src
export POSIXLOOM_DEMO=yes
printf '%s\n' "$POSIXLOOM_DEMO"
'@ | npm run posixloom -- repl

# ConPTY 交互模式：保留提示、颜色、按键和终端尺寸
npm run posixloom -- shell --pty -c 'read -p "name: " name; printf "hello %s\n" "$name"'
```

## 测试与质量门禁

干净检出可直接执行源码门禁：

```powershell
# 不生成文件的类型检查
npm run typecheck

# 源文件行尾与末尾换行检查
npm run format:check

# 格式、Rust Clippy、debug/release Host 与 TypeScript 生产构建
npm run verify
```

测试材料保留在本地，不纳入 Git。运行下面的命令前，需要准备同版本的 `tests/`、
`tsconfig.tests.json`、`scripts/run-tests.mjs`，以及 Rust 的 `local-tests/`、`tests/`、
`src/protocol_tests.rs` 和 `src/launcher/tests.rs`。性能测量另需 `scripts/benchmark.mjs`、
`scripts/workbench-benchmarks.mjs` 和 `benchmarks/`。已有工作区保留了这些文件；
新检出需从受信的本地备份恢复，缺失时测试命令会失败，不会报告跳过后成功。

```powershell
# Node 回归；先构建生产文件，再编译本地测试
npm test

# 快速模块测试 / 进程与打包集成测试
npm run test:unit
npm run test:integration
npm run test:coverage

# 将 SDK 打包并在仓库外离线安装，检查声明、公开导入与完整执行生命周期
npm run test:sdk

# 冷/热启动和有界输出收集的性能门禁
npm run benchmark:check

# Rust 本地回归；显式启用本地测试模块
cargo test --locked --features local-tests --manifest-path native/posixloom-host/Cargo.toml

# 源码门禁与完整本地回归
npm run verify:local
```

Windows CI 在 Node 22/24 上执行 `npm run verify`，组装开发包并核对完整性与运行时诊断。
Node/Rust 回归和性能预算在本地执行，CI 通过只代表源码与包检查通过。
本地采样方法见[性能指南](performance.md)。

Windows 的全量与集成测试最多同时运行 4 个测试文件，避免高核数机器把大量共享
MSYS 安装的夹具一起启动。测试中的并发执行、取消和跨进程互斥场景仍按原来的
并发方式验证；运行时并发配置不受测试调度限制影响。覆盖率测试采用相同的文件并发上限。

## 控制面调试

```powershell
npm run build:all
node dist/src/cli/main.js serve --stdio
# 已构建后的等价入口；--silent 屏蔽 npm 的启动提示
npm run --silent serve:stdio
```

该接口使用长度前缀 JSON 帧，不是逐行 JSON。机器客户端优先直接启动 `node dist/src/cli/main.js serve --stdio` 或便携包的 `posixloom.exe serve --stdio`；构建应在建立协议通道前完成，stdout 必须只包含帧。请求格式见 [Control protocol v1](../protocols/control-v1.md)。Shell 命令的状态提交格式见 [StateReport v1](../protocols/state-report-v1.md)。

## 嵌入 SDK

执行 `npm run build` 后，`npm pack` 生成包含公开 ESM 入口、TypeScript 声明和静态资源的本地安装包。宿主安装 tarball 后，可直接从 `posixloom-runtime` 导入。包保持 `private: true`，不会因此发布到公共仓库。

`RuntimeManager.create(runRoot)` 的参数是已有 PosixLoom 便携包或开发仓库根目录；SDK 安装包不附带第三方 Runtime 二进制。宿主工作区默认为进程 cwd，数据目录可通过 `POSIXLOOM_DATA_ROOT` 指定。示例位于 [`examples/embedded.mjs`](../../examples/embedded.mjs)，涵盖会话、精确 argv、二进制输出和 `finally` 中的 `runtime.close()`。

准备本地测试材料后，`npm run test:sdk` 从实际 tarball 创建临时离线消费项目，使用独立模块解析检查公共类型，再执行示例。它不从网络安装依赖。

## 常见问题

### npm 下载时 TLS 连接被重置

浏览器能联网、npm 却报 `ECONNRESET` 时，先检查 npm 是否使用了当前网络所需的代理。
本机曾启用 Windows 系统代理，但 npm 与环境变量均未配置代理，导致官方源直连失败。
通过已有代理请求同一个包时，证书校验和下载均成功。

```powershell
npm config get proxy
npm config get https-proxy
Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' |
  Select-Object ProxyEnable, ProxyServer
```

确认已有代理可用后，将下面的占位地址替换为实际地址，再执行锁文件安装：

```powershell
npm ci --https-proxy="http://<代理主机>:<端口>" --strict-ssl=true
```

该参数只作用于本次安装，不修改用户的 npm 配置。使用当前网络已有的代理地址；
项目不固定本机端口。证书校验保持开启，包仍从锁文件记录的官方地址下载。
系统使用 PAC 自动配置时，应先取得可供 npm 使用的代理地址，不能直接把 PAC URL
填入 `--https-proxy`。参数含义见 [npm 官方配置说明](https://docs.npmjs.com/cli/v11/using-npm/config/#https-proxy)。

### doctor 找不到 Bash

设置 `POSIXLOOM_BASH` 为本机 `bash.exe` 的绝对路径，或先按[发布与更新指南](release.md)物化完整组件目录。

### 修改后仍运行旧代码

`node dist/src/cli/main.js` 运行的是编译产物。先执行 `npm run build`，或使用会自动构建的 `npm run posixloom -- ...`。

### 哪些目录可以清理

`dist/` 和 `native/posixloom-host/target/` 可重新构建，`node_modules/` 可按锁文件恢复。
`data/` 可能含用户配置与任务历史，`artifacts/` 可能含验收证据或恢复快照；清理前须确认用途。
被忽略的测试文件应保留。`runtime/versions/runtime-dev/manifest.json` 与 `runtime/current`
是已提交的开发运行时元数据，也不应当作缓存删除。
