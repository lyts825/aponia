# 插件市场

本页描述市场中的**数据型命令包插件**：它不是加载到服务进程中的 JavaScript、DLL 或 Shell 启动脚本。安装操作只会验证 JSON 清单并原子写入 `$DATA/plugins/installed/<id>.json`；不会执行清单中的命令。

命令分类器、解析器、计划器和后端使用可信的进程内 `RuntimePlugin` 协议，详见[一切皆插件架构](plugin-architecture.md)。两类插件共享“能力可组合”的设计，但刻意采用不同信任边界：远程命令包永远不会自动变成进程内代码插件。

## 使用

```powershell
# 搜索内置与远程目录
npm run posixloom -- plugin search git

# 安装后查看
npm run posixloom -- plugin install git-review
npm run posixloom -- plugin list

# 只有显式 run 才会执行，并继续经过正常策略/路径/超时/trace 管道
npm run posixloom -- plugin run git-review diff-check

npm run posixloom -- plugin uninstall git-review
```

GUI 中的“载入”也只把命令放进编辑器，仍需用户再次点击“执行”。

## 开发命令包

可以用 CLI 生成一个最小的声明式插件目录，再校验清单：

```powershell
posixloom plugin init example-tools --directory .\example-tools
posixloom plugin validate .\example-tools\plugin.json
```

`init` 只创建 `plugin.json` 和 `README.md`，发现已有清单时拒绝覆盖。`validate` 使用
与市场安装相同的字段、命令和安全边界校验；插件始终是数据型命令包，不会因为生成或
校验而执行命令。

## 远程目录

用 `--marketplace https://example.com/posixloom-catalog.json` 或 `POSIXLOOM_MARKETPLACE_URL` 指定目录。远程目录必须使用 HTTPS；仅 `localhost`、`127.0.0.1` 与 `::1` 允许明文 HTTP，便于本地开发。

目录格式：

```json
{
  "schemaVersion": 1,
  "plugins": [
    {
      "manifestVersion": 1,
      "id": "example-tools",
      "name": "Example Tools",
      "version": "1.0.0",
      "description": "Read-only project helpers.",
      "author": "Example",
      "category": "Development",
      "tags": ["example"],
      "commands": [
        {
          "id": "status",
          "title": "Status",
          "description": "Show repository status.",
          "input": { "kind": "argv", "argv": ["git", "status", "--short"] }
        }
      ]
    }
  ]
}
```

`input.kind` 可为精确 `argv` 或原样 `text`。id、版本、字段长度、命令数量、argv 数量和超时都在安装前按上限验证；文件名只由校验后的 id 推导，不能包含路径穿越字符。远程目录默认限制为 2 MiB、10 秒，正文按流读取并在越界时立即取消，同时拒绝重定向。内置插件 id 是保留命名空间，远程目录和安装记录都不能用更高版本覆盖它。

安装记录先写同目录临时文件，再以单次原子 rename 发布。若平台无法原子替换
已有记录，安装会失败并保留旧记录；不会先删除可用版本再尝试移动新文件。

远程目录受 HTTPS 传输保护，但当前版本不提供独立的目录签名信任链。只应配置可信市场；安装前可在 GUI 中检查每条声明式命令。

## 开发测试与发布包

```powershell
posixloom plugin init example-tools --directory example-tools
posixloom plugin validate example-tools/plugin.json
posixloom plugin preview example-tools/plugin.json inspect
posixloom plugin test example-tools/plugin.json --fixtures fixtures.json
posixloom plugin pack example-tools/plugin.json --output example-tools.bundle.json
```

预览调用通常的计划与策略检查，不执行命令。fixture 文件格式：

```json
{"tests":[{"command":"inspect","expect":{"exitCode":0,"stdoutIncludes":"src"}}]}
```

测试前校验所有 fixture，再按顺序在独立会话中通过 PosixLoomService 执行；
支持 `exitCode`、`stdoutIncludes`、`stderrIncludes` 断言。
隔离的是会话状态；命令仍可修改工作区文件。失败测试使 CLI 返回非零退出码。
输入最多 1 MiB、100 个用例，未指定命令超时时使用 30 秒。

`pack` 生成包含规范化 manifest 与 SHA-256 的 JSON 命令包。
可选择使用 Ed25519 PEM 私钥签名：

```powershell
posixloom plugin pack example-tools/plugin.json --signing-key private.pem --output signed.bundle.json
posixloom plugin verify signed.bundle.json --public-key trusted-public.pem
posixloom plugin lock --output plugins.lock.json
posixloom plugin verify-lock plugins.lock.json
posixloom plugin run example-tools inspect --lock plugins.lock.json
```

验证公钥必须由使用者从可信渠道提供，不从包内采信。带签名的包缺少公钥时拒绝验证，
指定公钥时也不允许接受无签名包；无签名包只能验证内容哈希。
输出文件默认只创建、不覆盖。发布包是可交付的声明式 JSON，不包含可执行二进制；
这些工具不会自动上传到市场，也不会改变既有远程目录的信任模型。

版本锁包含所有已安装插件的 id、版本、内容摘要和来源。`verify-lock` 与
`run --lock` 都要求安装集合完全匹配，改动清单、增删插件或更换来源都会拒绝。
