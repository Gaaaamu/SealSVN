<div align="center">
  <img src="svn-tree-workbench/brand/sealsvn/ui/seal-512.png" alt="SealSVN" width="96" height="96" />
  <h1>SealSVN</h1>
  <p><strong>本地优先的 Windows SVN 树状工作台：独立桌面 GUI、按工作副本隔离的自定义脚本，以及面向 AI Agent 的内置 CLI 与 MCP 服务。</strong></p>
  <p>
    <a href="https://github.com/Gaaaamu/SealSVN/releases/latest"><img src="https://img.shields.io/github/v/release/Gaaaamu/SealSVN?label=release" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D6" alt="Windows 10 / 11" />
  </p>
  <p><a href="README.md">English</a> | 简体中文</p>
</div>

---

**SealSVN**（技术标识：`svn-tree-workbench`）是面向 Windows 10 / 11 的通用、本地优先 SVN 客户端，同时提供独立桌面 GUI、命令行工具（CLI）、浏览器工作台与 STDIO MCP 服务，共享同一个按需启动的本机后台。

## 与常见 SVN 客户端的不同之处

1. **独立树状工作台，而非资源管理器右键菜单**
   - 传统 Windows SVN 客户端（如 TortoiseSVN）主要依赖资源管理器右键菜单与平铺弹窗，跨层级查看变更或筛选文件时需要在文件夹和弹窗之间反复切换。
   - SealSVN 在一个独立窗口中集中提供 **目录树 / 平铺双视图切换**、多维状态与文件/目录筛选、即时路径搜索、按需 Diff 面板、待更新变更（Incoming Changes，含主副本与 `svn:externals` 分组）、修订日志（Log）、仓库浏览器（Repository Browser）和四窗格冲突编辑器（Conflict Editor）。
   - 针对**大型工作副本**（如含数万资源文件的游戏工程 `Content/Assets`）做了专门优化：刷新时先返回本地变更而不必苦等远端检查结束，大型未版本化目录按需展开，也可标记为不关注，大列表与任务输出全程虚拟滚动。

2. **双区域暂存（Two-Area Staging）与持久化提交草稿**
   - 本地变更分为互斥的上下两个区域：**其他本地变更（Other local changes）** 与 **待提交（Ready to commit）**。
   - 不同于传统客户端“打开提交窗口临时勾选、关掉弹窗勾选即丢失”的做法，SealSVN 将待提交路径集合与提交说明作为带版本号的草稿保存在本机：切换筛选条件、切换视图甚至重启程序都不会丢失已挑好的文件；被当前筛选条件隐藏的已选文件也会明确提示数量，防止漏交或误操作。

3. **按工作副本隔离的自定义脚本（如编译、打包、导表）**
   - 顶部工具栏右侧设有独立的 **运行（Run）** 按钮，支持为每个工作副本登记常用的本机脚本或可执行文件（`.cmd`、`.bat`、`.ps1`、`.exe`）——例如**工程编译脚本、资源打包/导表脚本、代码生成或提交前检查脚本**。
   - 设为默认后可一键在当前工作副本根目录启动，实时流式查看终端输出并支持随时取消；切换工作副本时自动切换到对应工程自己的脚本列表。
   - 严格的边界隔离：脚本不是 SVN 操作，`svn update` 不会自动触发脚本，AI Agent / MCP 也无权调用或修改它。

4. **原生支持 AI Agent（CLI & MCP），但保留人工执行闸门**
   - 同一个 `SealSVN-<version>-portable.exe` 既是桌面 GUI，也是命令行工具和 **STDIO MCP Server**，并与桌面窗口实时共享同一份待提交草稿与后台状态。
   - 你可以让 Claude Code、Codex、Cursor 等 Agent 通过 MCP 读取工作副本状态、查看 Diff / Log、从大量改动里把本次要交的文件挑进 **待提交** 列表、按乐观锁版本（`expectedRevision`）填写提交说明，或对明确列出的路径执行非递归 `svn add --depth empty`。
   - **Agent 绝不能直接执行 Commit、Revert、Delete 或运行脚本**：所有真正改写仓库或丢弃工作的操作，都必须回到 SealSVN 界面内经过一次性预览并由人工确认后才会执行。

5. **多工作副本切换与后台长任务**
   - 顶部入口可登记并一键切换多个工作副本（包括同一仓库的不同分支 checkout），各自保持独立的会话、筛选状态与提交草稿。
   - Checkout、Update、Commit 等耗时操作在后台运行，可隐藏进度窗口继续工作；产生冲突时支持在结果列表中直接预览选择 `Mine` / `Incoming`，或进入四窗格冲突编辑器逐块处理。

---

## 下载与安装

1. 前往 [**GitHub Releases**](https://github.com/Gaaaamu/SealSVN/releases/latest) 下载最新的 `SealSVN-<version>-portable.exe`。
2. 双击运行即可打开桌面端：
   - 首次双击会询问一次程序解压目录（默认 `%LOCALAPPDATA%\SealSVN\app`），之后直接从该目录秒开，不再重复解压，也不在 `%TEMP%` 留下临时目录。
   - 升级版本时直接打开新版 `SealSVN-<version>-portable.exe`，即可在同一目录原地更新。
   - 如需卸载，运行程序目录内的 `Uninstall SealSVN.exe`（删除程序目录与位置记录，默认保留本机草稿与界面设置）。

> **说明：** 当前发布包未附带代码签名证书，Windows 首次运行时可能提示“未知发布者”。

---

## 环境依赖：标准 `svn.exe` 命令行

`SealSVN-portable.exe` 已内置桌面运行时（Electron / Node.js，**无需安装 Node.js**），但它作为 SVN 外壳工作台，需要调用系统中的**标准 Subversion 命令行（`svn.exe`）**来读写工作副本与远端仓库。

### `svn.exe` 查找顺序

1. 环境变量 `SVN_TREE_WORKBENCH_SVN`（设为未加引号的 `svn.exe` 完整绝对路径时优先使用）。
2. **TortoiseSVN 命令行工具**默认安装目录（即使未加入 `PATH` 也会自动优先识别）。
3. 系统环境变量 `PATH` 中绝对目录下的 `svn.exe`。

### 如何安装或补装 `svn.exe`

- **如果你已经安装了 TortoiseSVN：**
  TortoiseSVN 默认安装有时未勾选命令行组件。重新运行 TortoiseSVN 安装程序，在组件列表中勾选 **Command line client tools** 即可（也可通过 winget 启动安装器并在向导中勾选）：
  ```powershell
  winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force
  ```
- **如果你没有安装 SVN 客户端（推荐独立命令行）：**
  可前往 [**SlikSVN 官网**](https://sliksvn.com/download/) 下载安装独立的标准 Subversion 命令行，或使用 Scoop / Chocolatey 安装：
  ```powershell
  scoop install sliksvn
  # 或
  choco install sliksvn -y
  ```
- **在软件内自检：**
  随时可在菜单 **帮助 → 关于 SealSVN** 中查看当前识别到的 `svn.exe` 版本与路径；若本机缺失，界面会直接给出适合当前环境的安装/补装命令供一键复制。

---

## 内置 CLI 与 Agent MCP 接入

带参数运行 `SealSVN-<version>-portable.exe`（或已解压程序目录中的 `sealsvn.com`）即可直接使用 CLI / MCP，不会弹出 GUI 窗口：

```powershell
# 查看内置的完整离线 CLI 与 Agent 指南（支持 --locale zh-CN 或 --locale en-US）
& "C:\Path\To\SealSVN-portable.exe" guide

# 列出所有可用工具及其 JSON Schema
& "C:\Path\To\SealSVN-portable.exe" tools

# 只读查询工作副本状态
& "C:\Path\To\SealSVN-portable.exe" call status --json "{\"path\":\"D:\\repo\"}" --read-only

# 输出本机 MCP 配置片段（含只读模式）
& "C:\Path\To\SealSVN-portable.exe" mcp-config
& "C:\Path\To\SealSVN-portable.exe" mcp-config --read-only
```

`mcp-config` 会输出已解压程序目录中 `sealsvn.com` 的固定完整路径，填入 Agent 宿主的 MCP 配置后，后续原地升级版本无需修改配置。也可在软件内点击 **帮助 → CLI 与 Agent** 查看并复制完整说明。

---

## 安全边界

- **仅限本机回环通信：** 本地服务仅监听 `127.0.0.1` 的随机端口，每次会话使用随机 Bearer Token；不注册常驻后台服务，不修改系统 `PATH`。
- **禁止任意命令拼接：** 所有 SVN 命令均通过参数数组、`shell: false` 与 `--non-interactive` 执行。
- **短期内存凭据：** 会话内输入的 SVN 用户名/密码默认仅在内存中保留 15 分钟，通过 `stdin` 传给 `svn.exe` 并强制 `--no-auth-cache`，用后立即清零，不落盘、不写日志。
- **只读保护：** 支持以 `--read-only` 启动只读会话，或通过环境变量 `SVN_TREE_WORKBENCH_READ_ONLY_ROOTS`（Windows 下分号分隔）将指定目录强制设为只读。
- **写操作预览与状态复核：** Commit、Update、Switch、Relocate、Revert、Resolve、Delete、Move、Rename、Lock、Unlock、Cleanup、Ignore、Branch / Tag、Merge、Properties、Patch 等写操作均需经过一次性预览，并在最终执行前重新校验 Working Copy Root、精确路径与当前 SVN 状态。

---

## 从源码构建与开发

**前置条件：** Windows 10 / 11、Node.js `>=22.21`、可用的 `svn.exe`（运行隔离仓库集成测试另需 `svnadmin.exe`）。

```powershell
cd svn-tree-workbench
npm ci
npm --prefix ui ci

# 类型检查、单元+集成测试、构建产物
npm run typecheck
npm test
npm run build

# 以独立工作台模式打开指定工作副本
npm start -- "D:\path\inside\working-copy"
```

### 仓库目录结构

```text
SealSVN/
├─ README.md                  # 英文项目主页
├─ README.zh-CN.md            # 简体中文项目主页（本文件）
├─ LICENSE                    # MIT 许可证
└─ svn-tree-workbench/        # 产品源码根目录
   ├─ brand/sealsvn/          # SealSVN 品牌图标与资源
   ├─ shared/                 # 服务端与前端共用的类型与纯逻辑
   ├─ locales/                # 中英文语言包与扫描白名单
   ├─ server/                 # 宿主无关 SVN 服务、HTTP、CLI 与 STDIO MCP
   ├─ ui/                     # Preact + TypeScript 前端
   ├─ desktop/                # Electron 主进程与打包资源
   ├─ scripts/                # 构建、打包、性能基准与 Windows 辅助脚本
   ├─ tests/                  # 单元测试与临时隔离 SVN 仓库集成测试
   └─ THIRD_PARTY_NOTICES.md  # 第三方依赖许可声明
```

---

## 开源许可

本项目采用 [MIT](LICENSE) 许可证开源。第三方依赖的许可证声明见 [`svn-tree-workbench/THIRD_PARTY_NOTICES.md`](svn-tree-workbench/THIRD_PARTY_NOTICES.md)。
