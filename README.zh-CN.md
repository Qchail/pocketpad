# pocketpad

<p align="center">
  <img src="web/icon.svg" width="128" height="128" alt="pocketpad icon">
</p>

<p align="center">
  <b>把手机变成 Mac 的全屏触控板和语音键盘。</b><br>
  不用装 App，不用注册账号，浏览器打开就能用——iOS / Android 都行。
</p>

<p align="center">
  <a href="#快速开始"><img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20iOS%20%7C%20Android-black"></a>
  <a href="requirements.txt"><img alt="Python" src="https://img.shields.io/badge/python-3.10%2B-blue"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green"></a>
  <a href="https://github.com/Qchail/pocketpad/pulls"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-brightgreen"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

---

<p align="center">
  <img src="docs/before.jpg" width="430" alt="使用前：坐直在桌前用键盘鼠标打字">
  &nbsp;&nbsp;
  <img src="docs/after.jpg" width="430" alt="使用后：靠躺在办公椅上翘着二郎腿，用手机语音操控 Mac">
</p>
<p align="center">
  <sub>之前：坐直、伸手够键鼠</sub> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; → &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; <sub>之后：靠躺、手机语音操控</sub>
</p>

**靠回椅背，Mac 就在手里。**

敲代码、写文档、改表格、回消息的时候，你本来不必坐得笔直、伸手去够键盘。

pocketpad 把整块手机屏幕变成 Mac 的触控板和语音键盘。往后一靠，手机握在手里，光标和文字就都听你的。

- **姿势解放**：不再被桌面和键鼠绑在椅子上。靠着的姿势比坐直舒服得多，想怎么躺怎么靠都行。
- **张嘴就能打字**：点「⌨ 输入」，手机输入框会自动显示 Mac 当前输入框里已有的文字，之后文字和光标/选区双向实时同步——手机端和电脑端的新增、修改、删除、移动光标都会互相镜像；点「发送」结束这次输入，并按设置决定是否回车。
- **图片和文件都能贴**：点「附件」直接打开系统选择菜单（照片图库 / 拍照或录像 / 选取文件，支持多选；也可在输入框直接粘贴剪贴板文件）。上传成功的图片 / 文件会在手机按钮上方显示缩略图 / 文件块和「已贴」标记。图片会贴到 Mac 当前输入框光标处；其他文件会保存到 Mac 的 `~/.config/pocketpad/received/` 并以文件附件贴入当前输入框。贴入附件后会继续实时镜像附件后面的文字，两边输入或修改都只更新这段文字，不会覆盖附件。
- **离远了也看得清**：人靠后了、眼睛离屏幕远了，双指一捏就能放大屏幕上的内容。
- **手势一个不少**：轻点单击、长按右键、双击按住拖拽；也能用左下角「按住 / 松开」按钮锁定鼠标左键，适合截图选区这类“按住了再滑”的操作；双指滑动滚动、捏合缩放；三指左右切桌面、上下唤调度中心、捏合开关 Launchpad；快速晃一晃，指针立刻放大并跳回屏幕中央。
- **屏幕快捷键**：手机屏幕底部可以放「快捷键1 / 快捷键2」这样的按钮，点一下就替你在 Mac 上按下设定的组合键或双击。点设置里的「屏幕快捷键」可自定义名称、修饰键、按键和双击，按键直接从内置虚拟键盘里点选（先点修饰键，再点主按键；「更多按键」里有 F1–F12、符号和翻页键）；长按按钮也能直接编辑。


## 为什么是这套设计

- **不开发原生 App，不用签名，不过期。** 手机端就是一个由 Mac 本地 HTTPS + WebSocket 服务提供的 PWA：iPhone 用 Safari「添加到主屏幕」，Android 用 Chrome「添加到主屏幕」，没有安装包、没有应用商店审核、没有 7 天重签。
- **语音不传音频。** 复用手机系统键盘自带的听写（iPhone 的 Siri 听写、Android 的 Gboard / 讯飞等）完成语音转文字，Mac 只收文本，实时同步到当前输入框（`pbcopy` → `⌘V`，再恢复原剪贴板），发送时可选 `⏎`。不装 Whisper，不上传音频，不下载模型。
- **原生注入输入事件。** 所有鼠标、滚动、缩放、空格、Launchpad、按键都通过 Quartz `CGEvent` 合成，所以一部手机能控制 Mac 上任意 App，不只是浏览器。
- **不塞爆连接。** 触摸位移按动画帧合并成每帧一条 WebSocket 消息，120 Hz 采样压成每帧一个小包。
- **只在局域网，令牌配对。** 配对链接里带随机令牌，无云端、无遥测。

## 功能

### 手势

| 手势 | 手机操作 | Mac 动作 |
| --- | --- | --- |
| 移动指针 | 单指拖动 | `MouseMoved` |
| 左键单击 | 单指轻点 | 按下 + 抬起 |
| 双击 | 连续两次轻点 | click state 1 → 2 |
| 拖拽 | 双击后按住移动 | `LeftMouseDown`、`MouseDragged…`、`LeftMouseUp` |
| 右键 | 单指长按（≥ 380 ms） | 右键按下 + 抬起 |
| 右键（备用） | 双指轻点 | 右键按下 + 抬起 |
| 滚动 | 双指滑动（上下 + 左右，带惯性） | 像素级 `ScrollWheel`（可反转方向） |
| 缩放屏幕 | 双指捏合 | macOS 辅助功能缩放（`NX_ZOOM`），平滑无级 |
| 调度中心 / 显示全部窗口 | 三指上滑 / 下滑 | `Ctrl+↑` / `Ctrl+↓` |
| 切换桌面 | 三指左右滑 | 连续切换 Space（Dock 滑动） |
| Launchpad | 三指捏合 / 张开 | 打开 / 关闭 Launchpad |
| 找指针 | 快速晃动触控板 | 放大指针并定位到屏幕中间 |

### 文字与语音

- 点「⌨ 输入」，手机输入框会自动显示 Mac 当前输入框里已有的文字；打字或用系统键盘的麦克风听写（iPhone 的 Siri 听写、Android 的 Gboard / 讯飞等）时，文字和光标/选区双向实时同步，手机端和电脑端的输入、修改、删除、移动光标都会互相镜像；点「发送」结束这次输入，可选自动回车。
- 点「附件」会直接弹出系统选择菜单（照片图库 / 拍照或录像 / 选取文件，可多选）；也可在输入框直接粘贴剪贴板文件。图片（PNG / JPEG / HEIC 等）会转成 PNG 贴入 Mac 当前聚焦的输入框光标处；其他文件（≤ 100 MB）会保存到 Mac 的 `~/.config/pocketpad/received/`，再以文件附件形式贴入当前输入框。选择图片 / 文件后，按钮上方会立刻出现变暗的本地预览并带旋转加载标记，上传成功后变为缩略图 / 文件块和「已贴」标记（点缩略图可在手机上全屏查看原图，原图保存在浏览器 IndexedDB 中；关闭后回到输入框且不会收起面板），方便确认已传到电脑；缩略图记录保存在手机本地（缩略图存 `localStorage`），刷新或重开页面后仍会保留，预览条末尾还有「+」按钮，可随时继续添加图片或文件；点击「清空附件」：会同时删掉电脑当前聚焦输入框里的附件，并清掉手机预览（保留输入框里的文字；如果电脑当前没有聚焦输入框，手机预览不会消失并会提示，避免出现手机清了、电脑还留着附件的情况）。点「发送」后手机上的附件预览会随本次发送一起清空。贴入附件后手机输入框只镜像附件后面的文字，手机或电脑继续输入、修改都只更新这段文字，不会覆盖附件。
- 「清空文字」会清空手机草稿，同时清空 Mac 输入框里已同步的文字（图片和文件要在预览条末尾的「清空附件」里单独删除）。
- 聚焦联动：Mac 上输入框获得焦点时，输入面板可自动弹出（设置里开关）。
- 手机端设置：触控板灵敏度、滚动灵敏度、反转滚动方向、发送时自动按回车、聚焦时自动弹出。
- Screen Wake Lock 保持页面常亮；WebSocket 断线自动重连（指数退避）。

## 快速开始

**环境要求：** macOS、Python 3.10+（在 3.15 上测试）、`openssl`（系统自带）或 [mkcert](https://github.com/FiloSottile/mkcert)、同一局域网下的手机（iPhone / Android），以及给启动终端的**辅助功能**权限。

```bash
git clone https://github.com/Qchail/pocketpad.git
cd pocketpad
./run.sh
```

`run.sh` 会创建 `.venv`、安装依赖、编译一个很小的原生 Dock 滑动辅助程序（Objective-C，有 `clang` 时自动编译），然后启动服务，在终端打印推荐 HTTPS 地址的**二维码**和备用链接：

```
  [二维码]

  [推荐·语音与PWA]  https://192.168.1.20:47800/?t=4f3a...
  [纯HTTP·仅触控/键盘] http://192.168.1.20:47801/?t=4f3a...
```

**首次使用注意顺序：** 如果想用可信证书（推荐，也是「添加到主屏幕」的前提），要先装根证书再开页面——mkcert 生效时终端会先打印 ① 根证书安装二维码（iPhone：描述文件 `/ca.mobileconfig`；Android：用浏览器打开 `http://<mac-ip>:47801/ca.pem`）和安装步骤，再打印 ② 触控板配对二维码。先按对应手机系统装好并信任 CA，再扫 ② 打开页面。也可以跳过 ① 直接扫 ②，然后在手机浏览器的证书警告页选择继续访问（iPhone Safari：点「显示详细信息 → 访问此网站」；Android Chrome：点「高级 → 继续前往」），代价是之后新会话还会弹警告、独立 PWA 模式可能打不开。

`?t=` 令牌会存进 `localStorage` 并从 URL 去掉，所以你可以「添加到主屏幕」，以后像 App 一样打开。

> [!IMPORTANT]
> 手机和 Mac 必须在**同一层二层网络**。如果 Mac 挂在第二级 NAT/中继路由后面（用 `traceroute` 看是否多了一跳，或两边不是同一个 `/24` 网段），手机就连不上服务器——见[常见问题](#常见问题)。

### 先检查环境

```bash
./run.sh --check
```

不启动服务，只打印版本、辅助功能授权状态、局域网 IP、证书模式和配对令牌。

### macOS 菜单栏 App（可选）

```bash
./scripts/build_mac.sh     # 用 PyInstaller 构建 dist/pocketpad.app
open dist/pocketpad.app
```

App 常驻菜单栏，启动时会自动弹出配对二维码窗口。菜单里可以重新显示二维码、复制访问地址 / 根证书地址、重新生成令牌、查看辅助功能权限和打开日志文件夹。首次安装后要在 **系统设置 → 隐私与安全性 → 辅助功能** 中勾选 `pocketpad` 并重新启动。打包版与开发版共用 `~/.config/pocketpad/` 和配对令牌。需要 Developer ID 签名时：

```bash
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" ./scripts/build_mac.sh
```

## 权限与 HTTPS

### 1. 辅助功能

没有它服务器无法合成鼠标键盘事件。把权限授给运行 `./run.sh` 的**终端 App**（用菜单栏 App 时授给 `pocketpad.app`）：

*系统设置 → 隐私与安全性 → 辅助功能 → 勾选 Terminal / iTerm / 你的终端*，然后重启 `./run.sh`。用 `./run.sh --check` 验证。

另外，当密码框处于 **Secure Input** 状态时，合成的键盘事件会被系统丢弃。

### 2. 手机信任 HTTPS（推荐）

HTTPS 才能启用 PWA 安装和浏览器的安全接口（如屏幕常亮、运动传感器等）。两种模式：

**mkcert（推荐）。** 安装 `mkcert`（`brew install mkcert`）后重启 `./run.sh`，会自动切换并打印安装根证书的二维码和地址：

- **iPhone：** 扫 CA 二维码（或在手机打开 `http://<mac-ip>:47801/ca.mobileconfig`）→ 允许下载描述文件 → 到 *设置 → 已下载描述文件*（或 *通用 → VPN 与设备管理*）安装 **pocketpad Root CA** → 到 *设置 → 通用 → 关于本机 → 证书信任设置* 打开完全信任开关。
- **Android：** 用手机浏览器打开 `http://<mac-ip>:47801/ca.pem` 下载证书 → 到 *设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书* 选中刚下载的文件（各家 ROM 路径略有差异）。

只需做一次；重启和 IP 变化都能继续用，因为会用同一个根证书按新 IP 自动重签。

**不装证书也能用。** 不管是 mkcert 签的证书还是内置 openssl 自签证书，都可以完全不装根证书：在手机浏览器的证书警告页选择继续访问（iPhone Safari：点「显示详细信息 → 访问此网站」；Android Chrome：点「高级 → 继续前往」），当次会话就能正常用。纯 HTTP 端口（47801）也保留，供触控和粘贴兜底。

安装并信任 CA（上面步骤）换来的是两点便利：浏览器重启或换 IP 重签证书后不再弹警告；**「添加到主屏幕」以独立 PWA 模式打开也能正常工作**（绕过警告的选择不会持久化到独立模式，不装 CA 时可能直接白屏）。

### 3. 本地网络权限

iPhone 上 Safari 询问「本地网络」权限时请允许；Android 一般无需单独授权，若系统询问请允许。双指捏合缩放需要先在 Mac 上开启系统缩放手势：

*系统设置 → 辅助功能 → 缩放 → 配合修饰键使用滚动手势缩放*。

## 使用

1. 启动 `./run.sh`（或菜单栏 App）。首次使用先按终端提示扫 ① 安装并信任根证书，再扫 ② 打开触控板（不装证书就直接扫 ② 后点「访问此网站」）。
2. 手机平放，整块屏幕当触控板用，手势见上表。
3. 点「⌨ 输入」→ 文本框聚焦并弹出系统键盘 → 点键盘上的 🎤 听写（iPhone 的 Siri 听写、Android 的 Gboard / 讯飞等）→ 说完点「发送」。文字会粘贴到 Mac 当前聚焦的输入框，默认再按一次回车。
4. 要传附件时，点输入面板底部的「附件」直接打开系统选择菜单（照片图库 / 拍照或录像 / 选取文件，支持多选），也可以在输入框直接粘贴文件。上传成功的图片 / 文件会在手机按钮上方显示缩略图 / 文件块和「已贴」标记。图片会直接贴到 Mac 输入框的光标处，其他文件会保存到 Mac 的 `~/.config/pocketpad/received/` 并以文件附件贴入。贴入后继续输入文字会实时同步到附件后面，点「发送」完成即可。
5. 点「关闭」收起输入面板，回到触控板。

## 配置

服务状态位于 `~/.config/pocketpad/`：

| 文件 | 用途 |
| --- | --- |
| `state.json` | 配对令牌 |
| `cert.pem` / `key.pem` | 覆盖所有本地 IP 的 TLS 证书 |
| `cert-meta.json` | 证书模式、名称和 CA 路径 |
| `pocketpad.log` | 菜单栏 App 日志 |
| `received/` | 手机发来的文件（普通文件保存于此；图片不落盘，直接贴入） |

可用环境变量 `POCKETPAD_STATE_DIR` 覆盖目录。手机端设置按设备存在 `localStorage`。

### 命令行参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--https-port PORT` | `47800` | HTTPS / WebSocket 端口 |
| `--http-port PORT` | `47801` | 纯 HTTP 兜底端口 |
| `--bind ADDR` | `0.0.0.0` | 监听地址（仅本机用 `127.0.0.1`） |
| `--no-https` | 关 | 不启用 HTTPS 监听 |
| `--no-http` | 关 | 不启用 HTTP 兜底监听 |
| `--new-token` | 关 | 重新生成配对令牌（旧链接立即失效） |
| `--regenerate-cert` | 关 | 强制重签 TLS 证书 |
| `--check` | 关 | 只做环境检查后退出 |
| `-v`, `--verbose` | 关 | 输出详细日志 |

## 安全说明

- 一切只在你自己的局域网内。**不要把 47800/47801 端口转发到公网。**
- 控制需要配对链接里的 bearer 令牌，`/ws` 和 `/tap` 会拒绝没有令牌的请求。
- 令牌泄露可用 `--new-token` 轮换，然后在手机上重开新链接。
- 服务器不采集音频，不保存你输入的内容。

## 常见问题

| 现象 | 原因 / 解决 |
| --- | --- |
| 手机白屏或「打不开网页」 | 手机和 Mac 不在同一局域网——检查不同 `/24` 网段、访客 Wi-Fi、AP 隔离、二级路由 NAT。Mac 上测 `curl -k https://<mac-ip>:47800/healthz`；手机上开 `http://<mac-ip>:47801/?t=<token>`。 |
| 指针不动 / 文字粘不出来 | 缺少辅助功能权限。`./run.sh --check` 应显示 `已授予 ✓`；把权限授给实际运行 Python 的进程（或 `pocketpad.app`）并重启。 |
| 页面显示「尚未配对」 | `localStorage` 里的令牌和服务器不一致（例如刚跑过 `--new-token`）。重新打开终端打印的带 `?t=…` 的链接。 |
| 手机打不开 HTTPS | 防火墙拦了 47800/47801；或证书没覆盖当前 IP（重启服务会自动重签）。用 `curl -k https://<mac-ip>:47800/healthz` 定位。 |
| 点击落到奇怪的位置 | 聚焦监听自动弹出了输入面板；或点到了触控板而不是系统键盘按钮。可在设置里关闭自动弹出。 |
| 文字粘错地方 | 粘贴总是发给 Mac 当前焦点输入框——先点目标输入框（或靠自动弹出聚焦）。 |
| 图片 / 文件贴不进去 | 确认 Mac 当前聚焦的是可编辑输入框，且目标 App 支持粘贴附件。图片上限 32 MB（PNG / JPEG / HEIC 等自动转 PNG 贴入）；其他文件上限 100 MB，会先保存到 `~/.config/pocketpad/received/` 再以文件附件贴入。 |
| 双指滚动方向不对 | 在手机设置里调滚动灵敏度 / 反转滚动。 |
| iPhone 怎么用 | 用 Safari 打开带令牌的 HTTPS 链接，可「添加到主屏幕」。不装 CA 就在证书警告页点「显示详细信息 → 访问此网站」；要装 CA 就扫 `/ca.mobileconfig` 二维码，在 设置 → 已下载描述文件 → 安装，再到 设置 → 通用 → 关于本机 → 证书信任设置 打开完全信任。语音输入用系统键盘上的 🎤 听写（Siri）。 |
| Android 怎么用 | 用 Chrome 打开带令牌的 HTTPS 链接，可「添加到主屏幕」。不装 CA 就在证书警告页点「高级 → 继续前往」；要装 CA 就访问 `http://<mac-ip>:47801/ca.pem` 下载，在 设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书 里导入（各家 ROM 路径略有差异）。语音输入用系统键盘的听写（Gboard / 讯飞等）。部分安卓机的三指截屏、边缘返回手势可能和触控板三指手势冲突，如遇到可在系统手势设置里调整。 |
| 菜单栏 App 日志 | `~/.config/pocketpad/pocketpad.log`（菜单里有打开日志文件夹）。 |

## 路线图

- [ ] Developer ID 公证发布 + Homebrew tap（`brew install --cask pocketpad`）
- [ ] 开机自启
- [ ] 屏幕键盘
- [ ] mDNS 发现（`pocketpad.local`）与快捷配对二维码
- [ ] 唤醒 Mac / 阻止休眠；多手机；按 App 配置
- [ ] 滚动加速与指针速度曲线

## 项目结构

```
pocketpad/
├─ pocketpad/
│  ├─ __main__.py       # 命令行参数、--check
│  ├─ config.py         # 端口、令牌、状态目录
│  ├─ certs.py          # mkcert 或 openssl 自签证书（带局域网 SAN）
│  ├─ input_control.py  # Quartz 鼠标键盘合成、辅助功能、屏幕缩放、Launchpad
│  ├─ focus_watch.py    # 追踪 Mac 聚焦的文本输入框（自动弹出输入面板）
│  ├─ macos_app.py      # 菜单栏 App（状态栏、二维码窗口、权限）
│  ├─ paths.py          # 源码与打包状态的资源路径
│  ├─ dockswipe_helper.m# 连续切换 Space 的 Objective-C 小助手
│  └─ server.py         # aiohttp HTTPS + HTTP + WebSocket 服务
├─ web/                 # 手机端 PWA（触摸手势、WS 协议、听写面板）
├─ docs/DESIGN.md       # 架构、协议、安全模型
├─ app.py               # 打包 .app 的入口
├─ scripts/build_mac.sh # PyInstaller 构建：辅助程序、图标、签名
├─ run.sh               # 一键启动，源码变化自动重启
└─ requirements.txt / requirements-dev.txt
```

## 参与贡献

欢迎提 Issue 和 PR。适合上手的点：手势调参、不同手机机型 / iOS、Android 版本与 ROM 的兼容细节、Windows / Linux 服务端移植、界面翻译。改动较大时请先开 Issue 讨论——协议和设计取舍都写在 [`docs/DESIGN.md`](docs/DESIGN.md)。

```bash
./run.sh -v             # 带详细日志运行（源码变化自动重启）
./run.sh --check        # 环境自检
./scripts/build_mac.sh  # 重新构建菜单栏 .app
```

## 许可

MIT © 2026 Qchail
