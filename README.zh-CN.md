<div align="center">
  <img src="svn-tree-workbench/brand/sealsvn/ui/seal-512.png" alt="SealSVN" width="96" height="96" />
  <h1>SealSVN</h1>
  <p><strong>Windows 桌面 SVN 客户端。在一个窗口里查看改动、挑选要提交的文件，也能让 AI Agent 帮忙整理，但提交始终由你确认。</strong></p>
  <p>
    <a href="https://github.com/Gaaaamu/SealSVN/releases/latest"><img src="https://img.shields.io/github/v/release/Gaaaamu/SealSVN?label=release" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D6" alt="Windows 10 / 11" />
  </p>
  <p><a href="README.md">English</a> | 简体中文</p>
</div>

<p align="center">
  <img src=".github/assets/workbench-zh-CN.png" alt="SealSVN 工作台：树状本地变更、待提交区域与已保存的提交说明" width="900" />
</p>

SealSVN 把资源管理器右键菜单和用完就关的提交弹窗收进了一个桌面窗口。面向动辄数万个资源文件的大型工作副本（比如游戏工程），只要 `svn.exe` 能连上的仓库都能直接用。

## 快速开始

1. 先确认本机有标准 `svn.exe`，TortoiseSVN 的 **Command line client tools** 或 SlikSVN 都行（[安装说明](#环境依赖标准-svnexe-命令行)）。
2. 去 [**Releases**](https://github.com/Gaaaamu/SealSVN/releases/latest) 下载 `SealSVN-<version>-portable.exe`，双击就能跑，不用装 Node.js，也没有安装程序。
3. 打开已有的工作副本，或者新建一次 Checkout。

## 主要特性

- 树状和平铺视图都能切，带状态筛选、路径搜索、Diff、待更新变更（含 `svn:externals`）、修订日志、仓库浏览器和四窗格冲突编辑器。
- 要提交的文件先放进 **待提交**，提交说明随时写；切筛选、切视图甚至重启程序，选好的文件和草稿都在。
- 大工作副本先刷出本地改动，不用干等远端检查；大的未版本化目录按需展开，长列表滚起来也不卡。
- 可以按工作副本挂自己的编译、打包、导表脚本，点一下直接跑并看实时输出。执行 Update 时绝不会自动触发这些脚本。
- 同一个 EXE 既能当 CLI 用，也是 MCP 服务。AI Agent 可以查状态、看 Diff 和日志，把文件挑进 **待提交** 并起草提交说明；但提交、还原、删除和跑脚本必须在界面里手动确认。
- 顶栏直接切多个工作副本。Checkout、Update、Commit 都在后台跑，遇到冲突可以在结果里直接选处理方式。

---

## 安装、更新与卸载

- 首次运行会问一次解压目录（默认 `%LOCALAPPDATA%\SealSVN\app`），后面都直接从这里启动，不会在 `%TEMP%` 留临时目录。
- 更新时直接打开新版 `SealSVN-<version>-portable.exe`，会在同一目录原地覆盖升级。
- 卸载运行程序目录里的 `Uninstall SealSVN.exe`，默认保留本机草稿和界面设置。

> **说明：** 当前发布包没有代码签名，Windows 首次运行时可能会弹“未知发布者”提示。

---

## 环境依赖：标准 `svn.exe` 命令行

`SealSVN-portable.exe` 自带 Electron / Node.js 运行时，**不需要装 Node.js**。但它只是 SVN 的桌面工作台，读写工作副本和连远端仓库还是要调用系统里的**标准 Subversion 命令行（`svn.exe`）**。

### `svn.exe` 查找顺序

1. 环境变量 `SVN_TREE_WORKBENCH_SVN`（设为不带引号的 `svn.exe` 完整绝对路径时优先使用）。
2. **TortoiseSVN 命令行工具**默认安装目录（没加进 `PATH` 也能自动识别）。
3. 系统 `PATH` 中各个绝对目录下的 `svn.exe`。

### 如何安装或补装 `svn.exe`

- 已经装了 TortoiseSVN 的话，安装程序默认有时不会勾命令行组件。重新跑一遍安装包勾上 **Command line client tools** 就行，也可以用 winget 拉起安装向导勾选：
  ```powershell
  winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force
  ```
- 没装过 SVN 客户端的话，直接装独立命令行更省事：去 [**SlikSVN 官网**](https://sliksvn.com/download/) 下载，或者用 Scoop / Chocolatey 安装：
  ```powershell
  scoop install sliksvn
  # 或
  choco install sliksvn -y
  ```
- 在软件里打开 **帮助 → 关于 SealSVN**，随时可以查看当前识别到的 `svn.exe` 版本和路径；如果本机缺失，界面会直接给出适合当前环境的安装或补装命令，点一下就能复制。

---

## 内置 CLI 与 Agent MCP 接入

给 `SealSVN-<version>-portable.exe`（或解压目录里的 `sealsvn.com`）传参数就会直接走 CLI / MCP 模式，不会弹 GUI 窗口：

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

`mcp-config` 会输出解压目录里 `sealsvn.com` 的固定完整路径，填进 Agent 宿主的 MCP 配置后，以后原地升级版本不用再改配置。在软件里点 **帮助 → CLI 与 Agent** 也能查看和复制完整说明。

---

## 安全边界

- 本地服务只监听 `127.0.0.1` 的随机端口，每次会话生成随机 Bearer Token；不注册后台服务，也不修改系统 `PATH`。
- 所有 SVN 命令都通过参数数组、`shell: false` 和 `--non-interactive` 执行，不做命令字符串拼接。
- 会话里填的 SVN 用户名和密码默认只在内存中保留 15 分钟，通过 `stdin` 传给 `svn.exe` 并强制带上 `--no-auth-cache`，用完立刻清零，不落盘也不写日志。
- 启动时加 `--read-only` 可以开只读会话，也可以通过环境变量 `SVN_TREE_WORKBENCH_READ_ONLY_ROOTS`（Windows 下分号分隔）把指定目录强制设为只读。
- Commit、Update、Switch、Relocate、Revert、Resolve、Delete、Move、Rename、Lock、Unlock、Cleanup、Ignore、Branch / Tag、Merge、Properties、Patch 这些写操作都要先经过一次性预览，执行前还会重新校验 Working Copy Root、精确路径和当前 SVN 状态。

---

## 从源码构建与开发

**前置条件：** Windows 10 / 11、Node.js `>=22.21`、可用的 `svn.exe`（跑隔离仓库集成测试还需要 `svnadmin.exe`）。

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
