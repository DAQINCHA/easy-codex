<img src="public/assets/icons/icon-192.png" align="right" width="84" height="84" alt="Easy Codex">

# Easy Codex

**Easy Codex — A simple Web UI for Codex.**

在电脑或手机浏览器里选择项目、继续终端里的 Codex 对话、查看和审阅改动。Codex 在运行服务的电脑上读写文件和执行命令。

[快速开始](#快速开始) · [Mac 客户端](#mac-客户端) · [日常使用](#日常使用) · [团队空间](#团队空间) · [数据与备份](#数据与备份) · [配置与开发](#配置与开发) · [运行维护指南](docs/operations.md)

## 快速开始

已有服务地址时，直接打开并登录。不要用同一份数据重复启动服务。

自己运行需要 Node.js 24 或更高版本。先用运行服务的账号在终端登录 Codex，确认可以对话。项目无需安装 npm 依赖或构建，在仓库根目录运行以下命令。

```sh
node server.js
```

打开 [http://127.0.0.1:8899/](http://127.0.0.1:8899/)。默认只监听本机，这个管理员地址免密。手机或其他电脑访问前，请先按[安装指南](docs/operations.md#在新机器上安装)设置管理员密码，再开放局域网或 Tailscale 地址。

### 开始第一条对话

1. 点侧栏「新对话」或手机顶部的「＋」。点输入框下方的项目名，选择已有项目或「选择新工作区」。
2. 输入要求，按 Enter 或点发送箭头。Shift+Enter 换行。可以先试一句「请读项目说明，告诉我从哪里开始看。请不要修改文件。」

要继续终端里的对话，先等任务完成并退出该对话，再从个人网页侧栏搜索标题。避免两端同时向同一条对话发消息。

## Mac 客户端

在装有 Xcode 或 Command Line Tools 的 Mac 上，从仓库根目录构建。应用使用系统自带的 Swift 和 WebKit，最低支持 macOS 13。

```sh
./shells/swift/build.sh
open "shells/swift/build/Easy Codex.app"
```

- **远程连接**只需在 Mac 上保留应用。按 ⇧⌘N 添加连接，填入可信服务器的地址和端口，选择「仅保存」或「保存并连接」。密码在登录页输入。
- **切换连接**时，点侧栏的连接名，再点目标名称。点右侧 ↗ 可另开窗口。按 ⌘1 至 ⌘9 按列表顺序切换，在「连接 → 管理连接」中可拖动排序、编辑或删除远程连接。
- **本机服务**默认关闭。需要时到「连接 → 管理连接」开启，再从列表末尾选择「本机」。客户端会先连接这台 Mac 上已有的服务。端口空闲时会用 Node.js 启动 Easy Codex 的 `server.js`，需要完整仓库和已登录的 Codex。找不到程序时，在「本机服务」下选择存放 Easy Codex 的文件夹。

关闭最后一个窗口会退出客户端，**由客户端启动的本机服务也会停止，可能中断任务**。远程服务和独立启动的本机服务继续运行。详见[客户端维护](docs/operations.md#mac-客户端)。

## 日常使用

| 想做什么 | 怎么操作 |
| --- | --- |
| 引用文件 | 输入 `@` 和文件名搜索工作区，或点「＋」上传。单个文件上限为 25 MiB |
| 先制定计划 | 使用 `/plan`。计划模式下，Codex 只能读取文件，不能联网 |
| 保持侧栏布局 | 刷新时分别恢复当前标签页的左右栏开关。右栏里的内容暂时无法恢复时，右栏仍保持打开。手机左栏与桌面左栏分开记忆 |
| 临时追问 | 输入 `/side`，沿用主对话的上下文。同一标签页刷新可接回正在生成的回答、草稿和最近的问答（约 8 MiB）。手动关闭面板、切换主对话、服务重启或闲置一小时后，临时旁聊会结束 |
| 补充要求 | 任务运行时可以排队发送或「立即插入」。待发消息可撤回输入框 |
| 找回对话 | 在侧栏搜索标题、正文和归档。通过「工具与设置 → 已归档」恢复对话 |
| 修改标题 | 点标题旁的按钮，手机上点「⋯ → 重新生成标题」。自动命名和重新生成都会调用模型，也可手动改名 |
| 复用指令 | 在「工具与设置 → 任务模板」保存提示词和快捷命令。输入 `/` 查看可用命令 |
| 查看更新 | 打开「工具与设置」读取 Codex 本机查新记录。橙点表示有新版，网页不会自动升级 |

编辑或重试会另开会话。**切换分支不会撤销已写入项目的改动。** 可在允许的仓库内审阅、撤销和重新应用改动。

手机上向右滑打开侧栏，向左滑关闭。Safari 可用「分享 → 添加到主屏幕」。开启「工具与设置 → 任务通知」后需保留至少一个页面打开。断网时可以继续写草稿，恢复连接后需手动发送。

## 团队空间

**仅向可信成员开放。** 成员共用团队身份、Codex 登录和额度，同一工作区的成员都能查看和编辑团队对话。完全访问模式下，命令可能访问工作区以外的文件。

1. 管理员打开「工具与设置 → 团队管理」，设置独立的团队密码。
2. 在「团队工作区」添加至少一个可用目录，选择默认工作区。
3. 开启团队访问，把面板显示的团队地址发给成员。团队入口默认关闭，开启后默认使用端口 `8900`，本机也要登录。

团队成员从侧栏切换工作区，共用管理员维护的任务模板。修改团队密码后全部成员需重新登录。

## 数据与备份

| 数据 | 默认位置 |
| --- | --- |
| Codex 个人和团队对话 | 共用原生库 `~/.codex/sessions/`，归档在 `~/.codex/archived_sessions/`。终端可能看到两类对话 |
| 个人分组、置顶、分支和导入 | `data/webui-library.json`、`data/webui-import.json` |
| 个人上传 | `data/uploads/` |
| 团队归属和上传 | `data/team/workspaces/<ID>/` 下的 `webui-library.json`、`webui-import.json` 和 `uploads/` |
| 网页设置 | `data/login.json`、`data/templates.json` 和 `data/team-access.json` |
| 草稿和外观 | 保存在当前浏览器。换设备、地址或端口后可能看不到原来的设置和草稿 |

升级前请核对[数据目录与迁移](docs/operations.md#数据目录与迁移)。如果数据目录里仍有 `codex/` 子目录，或模板只存在个人会话库中，服务会停止启动并提示迁移。旧版团队设置会暂停团队访问。请保留原数据。

运行 `npm run backup -- plan` 预览网页备份范围。**Codex 原生库和项目文件需要另行备份。** 即使移除了工作区，也要保留其归属记录，避免团队对话出现在个人列表。详见[备份与恢复](docs/operations.md#备份与恢复)。

## 配置与开发

项目设置统一使用 `EASY_CODEX_*`。升级时将旧前缀 `EASYTELL_`、`BATON_` 换成 `EASY_CODEX_`，保留后面的名称。用到的设置只有旧名时会提示改名。新旧同名设置并存时只读新值，即使新值为空。

| 变量 | 用途 |
| --- | --- |
| `EASY_CODEX_PORT`、`EASY_CODEX_TEAM_PORT` | 管理员端口也可通过通用变量 `PORT` 指定，默认 `8899`。团队端口默认是管理员端口加一 |
| `EASY_CODEX_HOST` | 单个监听地址，默认 `127.0.0.1` |
| `EASY_CODEX_LISTEN` | 优先于单个监听地址。保留本机入口，另填服务器 IPv4 地址和允许来源的前缀长度，如 `192.168.1.20/24`。多项用逗号分隔 |
| `EASY_CODEX_PASSWORD` | 通过受保护的进程环境预设管理员密码，优先于密码文件，不会自动写入文件 |
| `EASY_CODEX_SETUP_HOST` | 允许首次设密的服务端监听地址。能访问该入口的人都有机会先设置密码 |
| `EASY_CODEX_CODEX_BIN` | Codex 可执行文件路径，默认从 `PATH` 查找 `codex` |
| `EASY_CODEX_CWD` | 初始工作区，默认是本项目。`EASY_CODEX_CODEX_CWD` 可单独覆盖 |
| `EASY_CODEX_WORKSPACE_ROOTS` | 允许浏览的附加目录，用冒号分隔。相对路径从项目根目录算起。项目在 `services/` 下时默认附加该目录。`EASY_CODEX_CODEX_WORKSPACE_ROOTS` 可单独覆盖 |
| `EASY_CODEX_REVIEW_ROOT` | 管理员可撤销和重新应用改动的仓库范围，默认取初始工作区。团队使用当前共享工作区 |
| `EASY_CODEX_PROJECTLESS` | 设为 `true` 时允许不选项目开始，必须同时设置 `EASY_CODEX_REVIEW_ROOT` |
| `EASY_CODEX_DATA_DIR` | 网页数据目录，默认是项目下的 `data/`。请使用独立目录，避开 `public/` |
| `CODEX_HOME` | Codex 原生库和配置目录，默认 `~/.codex/` |

[服务入口](server.js)负责启动和监听。[网页入口](public/app/main.js)按功能导入[会话](public/app/threads/)、[输入框](public/app/composer/)、[消息](public/app/messages/)、[审阅](public/app/review.js)和[账号](public/app/ui/account.js)等模块，通过 `/api/rpc` 发送请求。团队请求只追加工作区参数 `workspace`。页面先加载含 Codex 专属样式的 [base.css](public/app/styles/base.css)，再加载 [skins.css](public/app/styles/skins.css)。[应用模块](lib/application.js)直接调用 [Codex 连接模块](lib/connection/codex.js)，使用一个 `codex app-server --stdio` 管理多条对话。

在服务所在电脑上运行 `curl --noproxy '*' -fsS http://127.0.0.1:8899/api/health` 检查默认端口。目录划分见[项目约定](AGENTS.md)，常驻服务 `easy-codex.service` 的配置和回退见[运行维护指南](docs/operations.md)。

## 许可

[MIT 许可](LICENSE) · [第三方图标声明](docs/third-party-notices.md)
