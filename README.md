<div align="center">
  <img src="svn-tree-workbench/brand/sealsvn/ui/seal-512.png" alt="SealSVN" width="96" height="96" />
  <h1>SealSVN</h1>
  <p><strong>Windows desktop SVN client. Review local changes, select the files to commit, and let AI agents assist with commit preparation, with every commit confirmed by the user.</strong></p>
  <p>
    <a href="https://github.com/Gaaaamu/SealSVN/releases/latest"><img src="https://img.shields.io/github/v/release/Gaaaamu/SealSVN?label=release" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D6" alt="Windows 10 / 11" />
  </p>
  <p>English | <a href="README.zh-CN.md">简体中文</a></p>
</div>

<p align="center">
  <img src=".github/assets/workbench-en-US.png" alt="SealSVN workbench: local changes in a tree, the Ready to commit area, and a saved commit message" width="900" />
</p>

SealSVN replaces Explorer context menus and one-time commit dialogs with a dedicated desktop window. It is designed for large working copies, such as game projects with tens of thousands of assets, and works with any repository accessible to `svn.exe`.

## Quick Start

1. Make sure a standard `svn.exe` is installed. Either TortoiseSVN's **Command line client tools** or SlikSVN works ([details](#requirement-standard-svnexe-command-line)).
2. Download `SealSVN-<version>-portable.exe` from [**Releases**](https://github.com/Gaaaamu/SealSVN/releases/latest) and double-click it. No Node.js or installer needed.
3. Open an existing working copy, or run a fresh Checkout.

## Highlights

- Browse changes in a tree or flat list, with status filters, path search, Diff, Incoming Changes (including `svn:externals`), Revision Log, Repository Browser, and a four-pane Conflict Editor.
- Move files into **Ready to commit** and draft your commit message whenever you want. Both survive filter changes, view switches, and restarts.
- Local changes show up before the remote check finishes. Large unversioned folders expand on demand, and long file lists stay smooth.
- Register build, packaging, or data-export scripts per working copy and watch live output. Running Update never triggers them.
- The same executable also provides a CLI and an MCP server. AI agents can read status, diffs, and logs, add files to **Ready to commit**, and draft commit messages. Commit, revert, delete, and script execution always require confirmation in the application.
- Switch between multiple working copies from the top bar. Checkout, Update, and Commit run in the background, with inline conflict choices in the result view.

---

## Install, Update & Uninstall

- First launch asks once where to unpack the app (default: `%LOCALAPPDATA%\SealSVN\app`). Future launches run directly from there without leaving temp folders behind.
- To update, open **Help → About SealSVN** and choose **Download and Install**, then **Restart to Update**. The download is checked against the SHA-256 that GitHub publishes for the release. Running a newer `SealSVN-<version>-portable.exe` also updates the same app directory in place.
- To uninstall, run `Uninstall SealSVN.exe` inside the app directory. Local drafts and settings are kept by default.

> **Note:** Releases are currently unsigned, so Windows SmartScreen may show an "Unknown publisher" prompt on first launch.

---

## Requirement: Standard `svn.exe` Command Line

`SealSVN-portable.exe` bundles its own Electron / Node.js runtime (**no Node.js installation required**), and calls a standard **Subversion command-line client (`svn.exe`)** on your machine to talk to working copies and repositories.

### How SealSVN Locates `svn.exe`

SealSVN looks in this order:
1. `SVN_TREE_WORKBENCH_SVN` environment variable (set to a full, unquoted absolute path to `svn.exe`).
2. **TortoiseSVN CLI** in its standard install directory (detected automatically even if it isn't on `PATH`).
3. Any standard `svn.exe` found in absolute directories on `PATH`.

### Installing or Repairing `svn.exe`

- **TortoiseSVN users:** The default TortoiseSVN installation may not include `svn.exe`. Re-run the installer and select **Command line client tools**, or start the installer through winget and select the option in the wizard:
  ```powershell
  winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force
  ```
- **Standalone command-line client:** Download [**SlikSVN**](https://sliksvn.com/download/) from its official page, or install it with Scoop / Chocolatey:
  ```powershell
  scoop install sliksvn
  # or
  choco install sliksvn -y
  ```
- **Checking from SealSVN:** Open **Help → About SealSVN** to view the detected `svn.exe` version and path, or to copy an install or repair command suited to your system.

---

## Using the Built-in CLI & Agent MCP

Passing arguments to `SealSVN-<version>-portable.exe` (or `sealsvn.com` inside the unpacked app directory) runs the built-in CLI/MCP without opening a GUI window:

```powershell
# Print the full offline CLI & Agent guide (use --locale zh-CN or --locale en-US)
& "C:\Path\To\SealSVN-portable.exe" guide --locale en-US

# List available tools and their JSON schemas
& "C:\Path\To\SealSVN-portable.exe" tools

# Query working copy status (read-only)
& "C:\Path\To\SealSVN-portable.exe" call status --json "{\"path\":\"D:\\repo\"}" --read-only

# Print the MCP configuration snippet for your machine
& "C:\Path\To\SealSVN-portable.exe" mcp-config
& "C:\Path\To\SealSVN-portable.exe" mcp-config --read-only
```

`mcp-config` prints the stable `sealsvn.com` path inside your unpacked app directory, so your agent's MCP config keeps working across in-place updates. The full guide is also available to view and copy inside the app under **Help → CLI & Agent**.

---

## Security Boundaries

- The local HTTP server binds strictly to `127.0.0.1` on a random port with a per-session random bearer token. No Windows background service is installed, and `PATH` is never modified.
- All SVN calls run with `shell: false`, explicit argument arrays, and `--non-interactive`. No arbitrary shell execution.
- Optional session credentials stay in memory for 15 minutes by default, pass to `svn.exe` via `stdin` with `--no-auth-cache`, and are zeroed out after use. Nothing is written to disk or logs.
- Pass `--read-only` to any session or set `SVN_TREE_WORKBENCH_READ_ONLY_ROOTS` (semicolon-separated on Windows) to lock specific directories to read-only access.
- Write and high-risk operations (`Commit`, `Update`, `Switch`, `Relocate`, `Revert`, `Resolve`, `Delete`, `Move`, `Rename`, `Lock`, `Unlock`, `Cleanup`, `Ignore`, `Branch / Tag`, `Merge`, `Properties`, `Patch`) require a one-time preview and revalidate the canonical working copy root, exact target paths, and current SVN state before running.

---

## Development from Source

**Prerequisites:** Windows 10 / 11, Node.js `>=22.21`, `svn.exe` (plus `svnadmin.exe` for isolated repository integration tests).

```powershell
cd svn-tree-workbench
npm ci
npm --prefix ui ci

# Typecheck, run unit + integration tests, and build
npm run typecheck
npm test
npm run build

# Launch standalone workbench against a working copy
npm start -- "D:\path\inside\working-copy"
```

### Repository Structure

```text
SealSVN/
├─ README.md                  # English overview (this file)
├─ README.zh-CN.md            # Simplified Chinese overview
├─ LICENSE                    # MIT License
└─ svn-tree-workbench/        # Product source root
   ├─ brand/sealsvn/          # SealSVN brand icons & metadata
   ├─ shared/                 # Shared types & pure logic
   ├─ locales/                # en-US / zh-CN catalogs & allowlist
   ├─ server/                 # Host-agnostic SVN service, HTTP server, CLI & STDIO MCP
   ├─ ui/                     # Preact + TypeScript frontend
   ├─ desktop/                # Electron main process & packaging resources
   ├─ scripts/                # Build, portable packaging, benchmarks & Windows helpers
   ├─ tests/                  # Unit tests & isolated temporary SVN repo integration tests
   └─ THIRD_PARTY_NOTICES.md  # Third-party dependency notices
```

---

## License

[MIT](LICENSE). Third-party dependency licenses are listed in [`svn-tree-workbench/THIRD_PARTY_NOTICES.md`](svn-tree-workbench/THIRD_PARTY_NOTICES.md).
