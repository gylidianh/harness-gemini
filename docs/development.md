# 源码与开发

对应 Harness Gemini 2.1.7。返回 [项目首页](../README.md)。

## 包含哪些内容

```text
app/
  desktop/       Electron 主进程、预加载、浏览器、通知与桌宠
  server/        本地 HTTP 服务、模型请求、存储、工具与技能
  shared/        桌面端与服务端共用逻辑
  dist/          由 app/ui/ 生成的可读前端产物
  ui/            完整可编辑前端与构建脚本
  build/         应用图标
  third-party/   第三方许可与来源说明
tools/           开发启动、校验与打包工具
tests/           使用独立临时数据的服务测试
```

运行模块与已发布的 2.1.7 程序归档逐文件核验一致；package.json 的构建脚本在打包时会被工具剔除，源码保留开发脚本。`SOURCE-MANIFEST.json` 保存发布源码的 SHA-256 与归档比对结果，不包含本机路径；依赖通过锁文件安装，`node_modules` 不入库。

前端源码在 `app/ui/`：从仓库根目录执行 `npm run build:ui --prefix app` 生成 `app/dist/`。

## 获取源码

源码直接保存在仓库的 `main` 分支。打开 [app 源码目录](../app/) 即可在线逐层浏览文件，也可克隆仓库：

```powershell
git clone https://github.com/gylidianh/harness-gemini.git
cd harness-gemini
```

`v1.3.10` 标签在源码上传前已发布，保持原样；已发布的 `v1.4.4`、`v2.1.1`、`v2.1.3`、`v2.1.4`、`v2.1.5` 和本次 `v2.1.7` 标签都指向对应源码。

## 环境与安装

- Node.js 22.12 或更新版本，附带 npm。
- 桌面功能及 Windows 安装包使用 Windows x64。
- 某些外置技能还需要 Python、PowerShell 或相应应用，具体见技能说明。

在仓库根目录执行：

```powershell
npm ci
npm ci --prefix app
```

根目录安装 Electron 和打包工具（44.7.2），`app/` 安装程序依赖。Electron 安装过程可能需要下载运行时。

## 开发运行

桌面版：

```powershell
npm run desktop
```

仅运行本地 HTTP 服务：

```powershell
npm start
```

服务默认监听 `http://127.0.0.1:4318`，可通过 `PORT` 环境变量更改端口。

这两个开发命令将数据放在仓库内被 Git 忽略的 `.local-data/` 和 `.local-workspace/`，不读取已安装程序的正常数据目录。开发数据不会随源码或安装包发布。

仅 Node.js 服务模式使用的密钥存储方式与桌面版不同：没有 Electron 系统密钥保护时，开发数据中的密钥以明文保存。请使用测试配置；需要真实连接时优先使用桌面版。

## 检查与测试

手机回复草稿和团队模型配置的回归测试位于 `tests/remote-question-draft.cjs` 与 `tests/remote-team-configuration.mjs`。

```powershell
npm run check
npm run verify:release
npm test
```

- `check` 检查源码中的本机路径、疑似凭据、意外数据文件和 JavaScript 语法。
- `verify:release` 比对应用文件与 2.1.1 发布源码清单的校验值。代码修改后出现差异是预期结果。
- `test` 启动独立临时服务，验证版本、界面资源、配置掩码和会话创建，不请求外部模型。

可在 Windows 上运行 `npm run smoke:desktop` 做桌面集成自检。结果保存在独立 `.local-data/smoke-*/report.json`。桌宠置顶等检查受桌面环境影响；应查看具体检查结果，不能把部分通过当作全部通过。

## Windows 打包

```powershell
npm run build:win
```

输出位于被 Git 忽略的 `release/`。仓库内打包配置使用 npm 下载的 Electron，而不是维护机器的本地 Electron 路径；已发布安装包本身不重新构建。打包使用当前 `app/` 源码与已有前端产物，保留应用标识和升级路径，不包含开发数据。

自行构建的安装包可能因依赖解析、构建工具或时间戳不同而具有不同校验值。公开发行的安装包以对应 Release 附带的 SHA-256 为准。

## 隐私与许可

不提交配置、密钥、会话、日志、工作文件、依赖目录或本机开发脚本。截图只能使用演示数据。自动扫描不能代替提交前审阅。

保留 `app/THIRD-PARTY-NOTICES.md`、`app/third-party/` 及 `app/dist/provider-brands/` 中的许可与来源说明。项目代码采用 MIT 许可（见根目录 LICENSE），不为第三方代码或商标新增授权。

## 浏览器与联网回归

```powershell
npm run test:network
npm run test:browser
npm run test:chromium
```

Chromium 测试使用 npm 安装的 Electron，测试窗口均隐藏，使用隔离临时目录；不会加载个人配置。测试产生的报告只在本机保存，不应上传未经脱敏的原始日志。

## 2.1.1 删除回归

```powershell
npm run test:deletion
npm run test:deletion:e2e
```

删除回归覆盖真实 HTTP/SSE、锁定与置顶保护、共享图片、失败重试、删除队列、分叉、快照生命周期和前端断流。E2E 使用完整 App 与本机 Edge/Chrome、独立临时数据及原生浏览器鼠标输入，要求最终结果、模态退出及磁盘清理同时成立。可通过 `CHROMIUM_PATH` 指定浏览器、`APP_ROOT` 指定应用根目录。

测试报告包含本机路径，只留在本地，不随源码发布。临时测试性能不代表所有真实目录，长时间无进度不能视为成功。

## 2.1.1 后台浏览器回归

```powershell
node tests/browser-background-ui.mjs
npm run test:browser
npm run test:chromium
```

真实 Electron 回归包含后台输入、滚动、拖拽、陈旧 ref、遮挡、文档切换、并发快照、密码屏蔽及取消输入释放。测试使用独立隐藏窗口，不代表所有真实桌面前后台状态均已覆盖。
