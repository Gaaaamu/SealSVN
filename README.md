<div align="center">
  <img src="svn-tree-workbench/brand/sealsvn/ui/seal-512.png" alt="SealSVN" width="96" height="96" />
  <h1>SealSVN</h1>
  <p><strong>A local-first Windows SVN workbench with a tree-first GUI, per-working-copy automation scripts, and a built-in CLI &amp; MCP server for AI agents.</strong></p>
  <p>
    <a href="https://github.com/Gaaaamu/SealSVN/releases/latest"><img src="https://img.shields.io/github/v/release/Gaaaamu/SealSVN?label=release" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-0078D6" alt="Windows 10 / 11" />
  </p>
  <p>English | <a href="README.zh-CN.md">简体中文</a></p>
</div>

---

**SealSVN** (technical ID: `svn-tree-workbench`) is a general-purpose, local-first Subversion client for Windows. It provides a standalone desktop workbench, a structured CLI, a browser workbench, and a STDIO MCP server—all backed by the same on-demand local runtime.

## How SealSVN Differs from Traditional SVN Clients

1. **Standalone Tree Workbench Instead of Explorer Context Menus**
   - Rather than scattering operations across Windows Explorer shell overlays and modal dialogs, SealSVN provides a dedicated workspace with a live **Tree / Flat** view toggle, multi-select status and object-type filters, instant path search, on-demand Diff, Incoming Changes (grouped across the main working copy and `svn:externals`), Revision Log, Repository Browser, and a four-pane Conflict Editor.
   - Tuned for **large working copies** (such as game projects with tens of thousands of files under `Content/Assets`): local status streams back before remote checks finish, large unversioned folders expand lazily and can be marked as not watched, and large change lists and job outputs are virtualized.

2. **Two-Area Staging & Persistent Commit Drafts**
   - Local changes are split into two mutually exclusive areas: **Other local changes** and **Ready to commit**.
   - Unlike traditional SVN commit dialogs where unticking or closing the window discards your selection, your staged file set and commit message are saved locally as a versioned draft across filter changes, view switches, and app restarts. Staged items hidden by active filters remain counted and protected from accidental omission.

3. **Custom Per-Working-Copy Scripts (Build, Pack, Check)**
   - Beyond SVN commands, the top toolbar includes a dedicated **Run** action where you can register local `.cmd`, `.bat`, `.ps1`, or `.exe` scripts for each working copy—for example, **project build scripts, asset packaging / data-export tools, code generators, or local verification scripts**.
   - Run your default script in the working copy root with one click, inspect live streaming terminal output, and cancel at any time.
   - Each working copy maintains its own script list. Scripts are never triggered automatically by `svn update` and are never exposed to AI agents or MCP.

4. **Built-in CLI & MCP for AI Agents—with a Human Execution Gate**
   - The single `SealSVN-<version>-portable.exe` binary acts as the desktop GUI, CLI, and **STDIO MCP server**, sharing the same background runtime and commit draft.
   - AI agents (Claude Code, Codex, Cursor, etc.) can inspect working copy status, diffs, and logs, stage or unstage exact paths into **Ready to commit**, draft commit messages with optimistic revision checks (`expectedRevision`), and run non-recursive `svn add --depth empty` on explicitly listed paths.
   - **Agents cannot commit, revert, delete, or run scripts.** Every write or destructive SVN operation must be reviewed and confirmed by the user inside the SealSVN GUI through a one-time preview.

5. **Multi-Working-Copy Switcher & Background Operations**
   - Register, pin, and switch between multiple working copies (including multiple checkouts of the same repository) from the top bar; each working copy keeps its own session, filters, tree expansion, and commit draft.
   - Long-running Checkout, Update, and Commit jobs run in the background and can be minimized to the top status indicator, with inline quick conflict resolution (`Mine` / `Incoming`) or full four-pane merge review when conflicts occur.

---

## Download & Installation

1. Download the latest `SealSVN-<version>-portable.exe` from [**GitHub Releases**](https://github.com/Gaaaamu/SealSVN/releases/latest).
2. Double-click `SealSVN-<version>-portable.exe` to open the desktop app:
   - On first launch, it asks once where to unpack the app directory (default: `%LOCALAPPDATA%\SealSVN\app`) and starts directly from there on subsequent launches without re-extracting or leaving temp folders behind.
   - To update, simply launch a newer `SealSVN-<version>-portable.exe`—it updates the existing app directory in place.
   - To uninstall, run `Uninstall SealSVN.exe` inside the app directory (removes the program files while keeping your local drafts and settings by default).

> **Note:** Releases are currently unsigned; Windows SmartScreen may show an "Unknown publisher" prompt on first launch.

---

## Requirement: Standard `svn.exe` Command Line

`SealSVN-portable.exe` bundles its own desktop runtime (Electron / Node.js—**no Node.js installation required**), but it relies on a standard **Subversion command-line client (`svn.exe`)** on your system to operate on working copies and repositories.

### How SealSVN Locates `svn.exe`

SealSVN checks in the following order:
1. `SVN_TREE_WORKBENCH_SVN` environment variable (if set to a full, unquoted absolute path to `svn.exe`).
2. **TortoiseSVN CLI** in its standard installation directory (detected automatically even if not on `PATH`).
3. Any standard `svn.exe` found in absolute directories on your system `PATH`.

### Installing or Repairing `svn.exe`

- **If you already use TortoiseSVN:**
  TortoiseSVN's installer does not always enable `svn.exe` by default. Re-run the TortoiseSVN installer and enable **Command line client tools** (or run via winget and tick the option in the wizard):
  ```powershell
  winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force
  ```
- **If you prefer a standalone SVN CLI (no Explorer shell extension):**
  Install [**SlikSVN**](https://sliksvn.com/download/) from its official download page, or via Scoop / Chocolatey:
  ```powershell
  scoop install sliksvn
  # or
  choco install sliksvn -y
  ```
- **Check inside SealSVN:**
  Open **Help → About SealSVN** at any time to verify the detected `svn.exe` version and path, or copy the appropriate install/repair command for your machine.

---

## Using the Built-in CLI & Agent MCP

Running `SealSVN-<version>-portable.exe` (or `sealsvn.com` inside the unpacked app directory) with arguments invokes the built-in CLI/MCP without opening a GUI window:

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

`mcp-config` outputs the stable `sealsvn.com` path inside your unpacked app directory so your Agent's MCP configuration stays valid across in-place upgrades. You can also view and copy the full guide inside the app under **Help → CLI & Agent**.

---

## Security Boundaries

- **Loopback-only service:** The local HTTP service binds strictly to `127.0.0.1` on a random port with a per-session random bearer token. No background Windows service is installed, and `PATH` is never modified.
- **No arbitrary shell execution:** All SVN invocations run with `shell: false`, explicit argument arrays, and `--non-interactive`.
- **Short-lived in-memory credentials:** Optional session credentials expire after 15 minutes by default, are passed to `svn.exe` via `stdin` with `--no-auth-cache`, and are zeroed out after use—never written to disk or logs.
- **Read-only protection:** Launch any session with `--read-only` or set `SVN_TREE_WORKBENCH_READ_ONLY_ROOTS` (semicolon-separated on Windows) to enforce read-only access on specific directories.
- **Verified write execution:** High-risk and write operations (`Commit`, `Update`, `Switch`, `Relocate`, `Revert`, `Resolve`, `Delete`, `Move`, `Rename`, `Lock`, `Unlock`, `Cleanup`, `Ignore`, `Branch / Tag`, `Merge`, `Properties`, `Patch`) require a one-time preview and revalidate the canonical working copy root, exact target paths, and current SVN state before executing.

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
