# Promptfoo 本地部署

源码：https://github.com/promptfoo/promptfoo

本次克隆：`0.125.1`，提交 `9a7187a`（浅克隆）。运行环境为项目内的 Node.js `24.22.3`，不修改系统 Node.js。

## 启动与停止

双击根目录的 **Start Promptfoo.cmd**，即可启动后台服务并打开浏览器。

地址：<http://127.0.0.1:15500>

也可以在项目根目录使用 PowerShell：

```powershell
.\start-promptfoo.ps1 -OpenBrowser
.\stop-promptfoo.ps1
```

如果本机执行策略不允许运行脚本，可使用与双击启动器相同的单进程参数（不会修改系统执行策略）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\start-promptfoo.ps1 -OpenBrowser
```

服务仅监听 `127.0.0.1`。启动器会检查重复启动和端口占用；停止脚本只停止本项目记录且身份匹配的服务进程。未设置开机自动启动。

## 数据与日志

- `.local/data/`：SQLite 评测数据库、配置和缓存，停止服务后保留。
- `.local/logs/`：运行日志；启动失败时先查看 `server.stderr.log`。
- `.local/node-v24.22.3-win-x64/`：项目专用 Node.js。
- `work/`：安装、构建日志及验证输出。

本地启动脚本关闭遥测、云端结果分享、自动更新检查及 Promptfoo 托管的远程生成。自行配置的模型 API 仍可调用。需要调整这些选项时，修改 `local-deploy/environment.ps1`。

## 运行自己的评测

命令行入口使用与网页相同的数据目录：

```powershell
.\run-promptfoo.ps1 --version
.\run-promptfoo.ps1 eval -c path\to\promptfooconfig.yaml --no-cache
```

题库支持 CSV、JSON、YAML 等。可以不设 `assert`，只生成内容后在网页人工评分、写评语；也可以设置规则、Python/JavaScript 或 LLM 评分器。

如使用需要密钥的模型，把密钥保存在仓库根目录已被 Git 忽略的 `.env` 中。网页服务启动时自动加载该文件；命令行评测需显式加入：

```powershell
.\run-promptfoo.ps1 eval -c path\to\promptfooconfig.yaml --env-file .env --no-cache
```

修改 `.env` 后重新启动网页服务。当前没有配置任何真实模型密钥。

## 不调用模型的验证样例

```powershell
.\run-promptfoo.ps1 eval -c local-deploy\smoke-test.yaml --no-cache -o work\smoke-results.json
```

此样例使用 `echo` 原样返回固定输入，不调用任何 LLM、也不产生 API 费用。两条样例分别供自动评分验证和人工评分体验；网页记录名称明确标注了它是部署检查。

## 修改源码后重新构建

```powershell
.\stop-promptfoo.ps1
.\local-deploy\rebuild.ps1
.\start-promptfoo.ps1 -OpenBrowser
```

源码及 lockfile 保持上游内容；启动脚本与 `local-deploy/` 是本地新增文件，尚未提交。`loopback-only.mjs` 只在启动服务时把默认监听地址限制为回环地址，没有修改上游服务源码。
