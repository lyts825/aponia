# Aponia

Aponia 是用于 Windows 自动化的便携 POSIX 命令运行时。它用同一接口执行 Windows 原生命令和 Bash 脚本，支持会话、路径映射、取消和执行记录。

## 快速开始

[GitHub Releases](https://github.com/lyts825/aponia/releases) 提供已发布版本的下载。下载 Aponia 的 Windows x64 便携包后，完整解压，再把目录加入 PATH。三个命令共用同一个原生宿主。

```powershell
aponia exec -- rg --version
apo explain --json exec -- rg --version
apsh -c 'printf "hello from Aponia"'
```

**aponia** 是主命令，**apo** 是等价简写。用 **apsh -c** 执行一条 Shell 命令，或用 **apsh script.sh** 运行脚本。

## 从源码构建

准备 Node.js 22 或更新版本、Git 和 Rust stable。Windows 需要 C++ 构建工具。运行 Shell 命令还需要可用的 Bash。

```sh
npm ci
npm run build:all
node dist/src/cli/main.js --version
node dist/src/cli/main.js exec -- node --version
npm run typecheck
```

用 **aponia runtime doctor** 查看依赖和宿主状态。执行前可用 **aponia explain** 查看后端选择和参数映射。配置运行时用 **APONIA_*** 环境变量，用户配置保存在 **.aponia/**。
