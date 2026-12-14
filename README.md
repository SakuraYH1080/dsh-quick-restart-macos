# Quick Restart for DSH Desktop (macOS)

[中文说明](#中文说明)

A DeepSeek Harness plugin for the macOS desktop app. It adds a power button immediately to the right of the refresh control in the session header. One click stops every running turn, gives the composer a chance to save its draft, then quits the desktop process in order and opens the same app again.

The button uses a power glyph instead of a second circular arrow: the control next door is already refresh, and two arrows side by side would be a guessing game. There is no confirmation dialog; the press is the confirmation.

## What a press does

1. **Draft first.** The page blurs the focused element and lets one animation frame pass (about 260 ms more in total), so the component that owns an unsent line in the composer writes it down before the process goes away.
2. **Cancel running work.** The Host half lists Sessions through `sessionController`, asks `cancel({ sessionId })` for every Session that reports `running`, and polls for up to 6 seconds until none of them reports `running` any more. A cancelled turn closes its own record instead of being cut off by a dying process.
3. **Quit in order.** The Host starts the detached helper `restart.sh` and answers the page. The helper re-checks that the recorded desktop main pid and Host pid still belong to this bundle and are still parent and child, then sends `SIGTERM` to the app's main process. Electron disconnects the Host, which runs its normal quit path: plugin tree disposed, Session store closed, process exits.
4. **Bounded escalation.** If the main process is still alive 12 seconds after `SIGTERM`, it gets `SIGKILL`. A Host still alive 8 seconds after its parent has exited gets `SIGTERM`, then `SIGKILL` three seconds later if needed. A stale Host never survives next to the new instance.
5. **Relaunch with proof.** Once the old instance is gone, the helper tries `open -n <bundle>`, then plain `open <bundle>`, then the bundle binary directly. A strategy counts only when the new main pid is still the same live main 2.5 seconds after it appears — `open` returning 0, or a pid flashing by, proves nothing.
6. **Success means the desktop is back.** The helper logs `=== done ok` only after that main process has spawned both the desktop Host and a renderer process (checked for up to 20 seconds). It never removes Electron's own singleton files, and it skips launching when a live main already exists.

The helper receives the bundle path, pids and log path from the Host and refuses to act if the process identities no longer match. Everything is plain readable JavaScript and POSIX shell: no dependencies, no build step, no calls anywhere except the DSH loopback routes described below.

## Limits worth knowing

- **macOS desktop app only.** Web-only profiles, other operating systems and non-desktop Hosts get `supported: false`, and the button hides itself. It also needs the ordinary Electron shell of DeepSeek Harness (`Contents/MacOS/DeepSeek Harness`). Built and tested against DSH Desktop 0.3.0-rc.1; the manifest accepts 0.3.x.
- **One click stops all running turns and restarts immediately**, without a dialog. The draft save covers the composer (via blur); any other unsaved editing state belongs to its component and is not guaranteed. Save important work before pressing.
- **Restart proceeds even when work refuses to stop.** If a Session still reports `running` after 6 seconds, or listing/cancelling fails, the event is logged and the restart goes ahead. Escalation to `SIGKILL` is also logged. In those cases in-flight turn output may end abruptly.
- **Nothing else is reset.** Login state, Sessions, workspaces and settings stay where they are; only the process lifecycle is touched. Logs are appended to `~/.dsh/logs/quick-restart-macos.log` (or `$DSH_HOME/logs/quick-restart-macos.log`).

## Install

After the catalog entry for this repository is live in dsh-market, search for **Quick Restart for macOS**, or install directly:

```sh
dsh plugin --profile desktop add github:SakuraYH1080/dsh-quick-restart-macos
```

Installing from a local checkout works the same way:

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-quick-restart-macos
```

A prebuilt tarball is also attached to each GitHub Release for storefronts that prefer it. Changes to the Host half take effect after DSH is fully quit and opened again — which is exactly what the button does.

## HTTP API

Both routes live on DSH's own web server and keep its default `required` admission: only an admitted DSH connection, such as the app's own page, can call them. Unauthenticated requests — including loopback `curl` without DSH credentials — receive `401 Unauthorized`. Responses are JSON with `Cache-Control: no-store`.

| Route | Effect |
| --- | --- |
| `GET /dsh-quick-restart-macos/status` | Read-only. Reports `supported`, the bundle path, main and Host pids, number of running turns, whether a restart is already in flight, and the helper and log paths. Other methods: `405`. |
| `POST /dsh-quick-restart-macos/restart?dryRun=1` | Read-only rehearsal. Returns `200` with `status: "dry-run"` and what would be stopped. Nothing is cancelled, spawned or signalled. |
| `POST /dsh-quick-restart-macos/restart` | The press. `200` with `status: "restarting"` and a work summary (cancelled Sessions, remaining count); `202` when a restart is already in flight; `409` unsupported target; `503` helper or executable missing. |

The page sends same-origin credentials and JSON. If DSH has not quit within 9 seconds the in-page notice changes and points to the log instead of pretending the press worked.

## Log

`$DSH_HOME/logs/quick-restart-macos.log` (default `~/.dsh/logs/quick-restart-macos.log`). Read from the latest `=== restart begin`. `=== done ok ... desktop Host and renderer up` means the new main process came up with its desktop Host and a renderer. If no launch strategy produced a surviving main, the helper exits with status `4` and says the app has to be started by hand.

## Files

| File | Role |
| --- | --- |
| `index.js` | Host half: process discovery, cancels running turns, spawns the helper, serves the two routes. |
| `client.js` | Web half: registers the power button next to refresh (slot order 30), saves the draft on press, shows progress. |
| `restart.sh` | Detached helper that stops the old instance and relaunches the bundle with verification. |
| `cordis.patch.yml` | Bundle patch that inserts the Host half into the profile. |
| `locale/en.json`, `locale/zh.json` | Title and description shown by DSH's plugin manager. |
| `icon.svg` | Plugin icon. |

## License

[MIT](./LICENSE) © 2026 SakuraYH1080

---

## 中文说明

这是一个面向 **macOS 版 DeepSeek Harness 桌面端** 的插件：在会话标题栏刷新键的右侧放一个电源按钮。单击后，它会停止所有正在运行的回合，给输入框留出保存草稿的时间，然后让桌面端主进程有序退出，并用同一个应用包重新启动。

按钮故意使用电源图标而不是第二个环形箭头——旁边已经是刷新键，两个箭头并排只会让人猜。没有确认弹窗，按下即确认。

### 一次点击做了什么

1. **先保存草稿**：页面让当前焦点失焦，并等待一帧（前后共约 260 毫秒），让输入框所属组件把未发送的文字写下来。
2. **取消运行中的任务**：Host 半侧通过 `sessionController` 列出会话，对所有 `running` 的会话调用 `cancel({ sessionId })`，再最多轮询 6 秒直到没有会话仍报告 `running`。被取消的回合会写下自己的结束记录，而不是被正在退出的进程拦腰截断。
3. **有序退出**：Host 启动独立于宿主的 `restart.sh` 后应答页面。脚本先复核记录的应用主进程 pid 与 Host pid 仍属于这个应用包、仍是父子关系，再向主进程发送 `SIGTERM`。Electron 断开 Host 的 IPC 后，宿主走正常退出流程：释放插件树、关闭会话存储、进程退出。
4. **超时升级**：主进程在 `SIGTERM` 后 12 秒仍未退出会被 `SIGKILL`；主进程退出 8 秒后 Host 还活着，会先收到 `SIGTERM`，3 秒后仍在则 `SIGKILL`。旧宿主不会和新实例并存。
5. **带验证地重启**：确认旧实例已消失后，脚本依次尝试 `open -n <应用包>`、普通 `open <应用包>`、直接运行应用包内的可执行文件。只有新主进程出现 2.5 秒后仍是同一个存活的主进程，这一策略才算成功。
6. **确认桌面端真的回来了**：新主进程出现桌面 Host 和渲染进程（最多检查 20 秒）之后，脚本才记录 `=== done ok`。脚本不会删除 Electron 自己的单实例文件，发现已有存活主进程时也不会重复启动。

脚本不会清除登录态、会话、工作区或设置，只处理进程生命周期。日志写入 `~/.dsh/logs/quick-restart-macos.log`（或 `$DSH_HOME/logs/quick-restart-macos.log`）。

### 需要注意的限制

- **仅支持 macOS 桌面版**。仅网页的 profile、其他操作系统或非桌面宿主会得到 `supported: false`，按钮自动隐藏。应用包需是 DeepSeek Harness 的常规 Electron 外壳（`Contents/MacOS/DeepSeek Harness`）。已针对 DSH Desktop 0.3.0-rc.1 构建和验证，manifest 接受 0.3.x。
- **按下即停止所有运行中的回合并立即重启**，没有二次确认。草稿保存覆盖输入框（通过失焦触发）；其他未保存的编辑状态由各自的组件负责，不作保证。请先保存重要工作。
- **任务拒绝停止时仍会继续重启**。若 6 秒后仍有会话报告 `running`，或列出/取消会话失败，事件会写入日志，重启照常进行；升级到 `SIGKILL` 同样会记录。这些情况下正在输出的回合内容可能突然结束。
- 9 秒内 DSH 还没有退出时，页面上的提示会改为指向日志，而不会假装重启成功。

### 安装

dsh-market 收录本仓库的条目生效后，搜索「快速重启（macOS）」即可；也可以直接安装：

```sh
dsh plugin --profile desktop add github:SakuraYH1080/dsh-quick-restart-macos
```

本地目录安装方式相同：

```sh
dsh plugin --profile desktop add /绝对路径/dsh-quick-restart-macos
```

每个 GitHub Release 还附有一个预构建 tarball，供优先使用预构建包的商店使用。修改 Host 半侧代码后，需要像按钮那样完整退出并重新打开 DSH 才会生效。

### 接口与日志

- `GET /dsh-quick-restart-macos/status` 只读状态；其他方法返回 `405`。
- `POST /dsh-quick-restart-macos/restart?dryRun=1` 只读预演，不取消、不启动、不发信号。
- `POST /dsh-quick-restart-macos/restart` 执行重启。`200` 返回 `status: "restarting"` 与任务摘要；已有重启在进行时返回 `202`；找不到目标返回 `409`；缺少脚本或可执行文件返回 `503`。

两个路由都保留 DSH Web 服务器默认的 `required` 准入策略：只有已通过 DSH 认证的连接（例如应用自己的页面）才能调用，未认证的本机请求会收到 `401 Unauthorized`。响应为 JSON 且 `Cache-Control: no-store`。日志从最近一条 `=== restart begin` 看起；出现 `=== done ok ... desktop Host and renderer up` 表示新主进程已带着桌面 Host 和渲染进程启动。若所有启动策略都失败，脚本以状态码 `4` 退出并在日志中说明需要手动启动应用。

[MIT 许可证](./LICENSE) © 2026 SakuraYH1080
