<div align="center">
  <img src="svn-tree-workbench/brand/sealsvn/ui/seal-512.png" alt="SealSVN" width="96" height="96" />
  <h1>SealSVN</h1>
  <p><strong>Windows 桌面 SVN 客户端。在同一窗口中查看本地变更、选择待提交文件，并支持 AI Agent 辅助整理提交，提交操作始终由用户确认。</strong></p>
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

SealSVN 以独立的桌面窗口取代资源管理器右键菜单和一次性的提交对话框，适用于包含大量资源文件的工作副本（例如游戏工程），并支持 `svn.exe` 可访问的任意仓库。

## 快速开始

1. 确认本机已安装标准的 `svn.exe`，可使用 TortoiseSVN 的 **Command line client tools** 或 SlikSVN（参见[环境依赖](#环境依赖标准-svnexe-命令行)）。
2. 从 [**Releases**](https://github.com/Gaaaamu/SealSVN/releases/latest) 下载 `SealSVN-<version>-portable.exe` 并双击运行。无需安装 Node.js，也无需运行安装程序。
3. 打开已有的工作副本，或新建 Checkout。

## 主要特性

- 支持树状与平铺两种视图，提供状态筛选、路径搜索、Diff、待更新变更（含 `svn:externals`）、修订日志、仓库浏览器和四窗格冲突编辑器。
- 待提交文件和提交说明保存为本地草稿，切换筛选条件、切换视图或重启程序后均会保留。
- 刷新时优先显示本地变更，无需等待远端检查完成；大型未版本控制目录按需展开，长列表保持流畅滚动。
- 可为每个工作副本登记编译、打包、导表等本地脚本，一键运行并实时查看输出。执行 Update 不会自动触发这些脚本。
- 同一个可执行文件同时提供 CLI 和 MCP 服务。AI Agent 可以查询状态、查看 Diff 和日志、将文件加入 **待提交** 并起草提交说明；提交、还原、删除和运行脚本必须由用户在界面中确认。
- 支持在顶栏切换多个工作副本。Checkout、Update、Commit 在后台执行，出现冲突时可直接在结果列表中选择处理方式。

---

## 安装、更新与卸载

- 首次运行时会询问程序解压目录（默认 `%LOCALAPPDATA%\SealSVN\app`），此后直接从该目录启动，不会在 `%TEMP%` 中留下临时目录。
- 更新时在 **帮助 → 关于 SealSVN** 中点击“下载并安装”，下载完成后点击“重启并更新”即可。下载的文件会按 GitHub 为该版本公布的 SHA-256 校验。也可以直接运行新版 `SealSVN-<version>-portable.exe`，程序同样会在原目录中完成升级。
- 卸载时运行程序目录中的 `Uninstall SealSVN.exe`，默认保留本地草稿和界面设置。

> **说明：** 当前发布包未进行代码签名，首次运行时 Windows 可能显示“未知发布者”提示。

---

## 环境依赖：标准 `svn.exe` 命令行

`SealSVN-portable.exe` 已内置 Electron / Node.js 运行时，**无需另行安装 Node.js**。读写工作副本和访问远端仓库时，SealSVN 会调用系统中已安装的**标准 Subversion 命令行客户端（`svn.exe`）**。

### `svn.exe` 查找顺序

1. 环境变量 `SVN_TREE_WORKBENCH_SVN`（值为不带引号的 `svn.exe` 完整绝对路径时优先使用）。
2. **TortoiseSVN 命令行工具**的默认安装目录（未加入 `PATH` 时也可自动识别）。
3. 系统 `PATH` 中各绝对路径目录下的 `svn.exe`。

### 如何安装或补装 `svn.exe`

- **已安装 TortoiseSVN：** TortoiseSVN 默认安装可能未包含命令行组件。请重新运行安装程序并勾选 **Command line client tools**，或通过 winget 启动安装向导后勾选：
  ```powershell
  winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force
  ```
- **未安装 SVN 客户端：** 建议安装独立的命令行客户端。可从 [**SlikSVN 官网**](https://sliksvn.com/download/) 下载，或通过 Scoop / Chocolatey 安装：
  ```powershell
  scoop install sliksvn
  # 或
  choco install sliksvn -y
  ```
- **在软件内检查：** 可通过 **帮助 → 关于 SealSVN** 查看当前识别到的 `svn.exe` 版本和路径；若未检测到，界面会提供适用于当前环境的安装或修复命令，可直接复制。

---

## 内置 CLI 与 Agent MCP 接入

带参数运行 `SealSVN-<version>-portable.exe`（或解压目录中的 `sealsvn.com`）时，程序以 CLI / MCP 模式运行，不打开图形界面：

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

`mcp-config` 会输出解压目录中 `sealsvn.com` 的固定完整路径。将其填入 Agent 的 MCP 配置后，后续原地升级无需修改配置。完整说明也可在软件内通过 **帮助 → CLI 与 Agent** 查看和复制。

---

## 安全边界

- 本地服务仅监听 `127.0.0.1` 上的随机端口，每次会话使用随机生成的 Bearer Token；不注册后台服务，不修改系统 `PATH`。
- 所有 SVN 命令均以参数数组、`shell: false` 和 `--non-interactive` 方式执行，不进行命令字符串拼接。
- 会话中输入的 SVN 用户名和密码默认仅在内存中保留 15 分钟，通过 `stdin` 传给 `svn.exe` 并附加 `--no-auth-cache`，使用后立即清除，不写入磁盘或日志。
- 可使用 `--read-only` 启动只读会话，或通过环境变量 `SVN_TREE_WORKBENCH_READ_ONLY_ROOTS`（Windows 下以分号分隔）将指定目录设为只读。
- Commit、Update、Switch、Relocate、Revert、Resolve、Delete、Move、Rename、Lock、Unlock、Cleanup、Ignore、Branch / Tag、Merge、Properties、Patch 等写操作均需经过一次性预览，执行前会重新校验工作副本根目录、目标路径和当前 SVN 状态。

---

## 从源码构建与开发

**前置条件：** Windows 10 / 11、Node.js `>=22.21`、可用的 `svn.exe`（运行隔离仓库集成测试还需要 `svnadmin.exe`）。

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
