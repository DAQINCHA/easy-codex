# Easy Codex 项目约定

## 文件归属

每个文件只有一个归属。按使用位置和功能选择目录，优先沿用已有分类。一个文件能讲清的独立功能，服务端直接放在 `lib/`，网页端直接放在 `public/app/`。同一功能的多个模块需要一起维护时，再建子目录并更新本页。是否拆分不设文件数或代码行数门槛。

目录和模块名用小写英文，多个单词用短横线连接。不要建 `misc/`、`other/`、`utils/` 等杂项目录。

| 位置 | 允许放置的内容 |
| --- | --- |
| `test/` | 项目正式属性测试，由 `npm test` 运行。只使用生成的数据，不连接真实 Codex 进程、个人会话库和常驻服务 |
| 项目根目录 | `server.js`、`package.json`、`AGENTS.md`、`README.md`、`LICENSE`、`.gitignore` 和本机部署配置。其余文档放 `docs/`，维护脚本放 `scripts/`，运行数据只放 `data/` 或配置的私有位置 |
| `lib/` | 服务端模块。`application.js` 负责连接各模块和处理网页请求 |
| `public/` | 唯一网页静态目录。本层只放 `index.html`、`manifest.webmanifest`、`sw.js` 和 `app/`、`shared/`、`icons/` 三个子目录。离线脚本在根路径服务整个站点 |
| `public/app/` | 网页功能模块。`main.js` 是主页面入口，`login.js` 是登录入口 |
| `public/shared/` | 只收录前后端都实际使用、可公开的共用逻辑，例如[审阅差异](public/shared/review-diff.js)、消息、错误、媒体地址和附件路径处理。不得读取服务端文件、凭据或浏览器页面状态 |
| `public/icons/` | 网站图标和安装图标。Mac 构建脚本用 `icon-512.png` 生成应用图标 |
| `shells/swift/` | Mac 客户端的 `Info.plist` 和 `build.sh`。原生代码放 `sources/`，仅由客户端注入的脚本和样式放 `resources/`。`build/` 只放本机构建产物，不提交 |

## 公共功能放在哪里

| 职责 | 服务端 `lib/` | 网页 `public/app/` |
| --- | --- | --- |
| 账号、头像、用量 | [account/](lib/account/) | [ui/account.js](public/app/ui/account.js) |
| 改动审阅、差异和补丁 | [review.js](lib/review.js) | [review.js](public/app/review.js) |
| 配置、数据目录保护、备份范围 | [config.js](lib/config.js) | — |
| 登录、密码、请求权限 | `security/` | `login.js` |
| Codex 连接、消息协议、事件和状态同步 | `connection/` | `connection/` |
| 会话、分组、搜索、历史、归档、侧聊和子任务 | `threads/` | `threads/` |
| 团队授权和团队工作区 | `team/` | `workspace/` |
| 目录、工作区和文件访问 | `workspace/` | `workspace/` |
| 图片、视频、附件 | [media.js](lib/media.js) 处理媒体，`workspace/` 处理文件访问 | `media/` |
| 输入框、权限、计划、模型、草稿、快捷指令、待发队列 | `threads/` 管理任务队列 | `composer/` |
| 消息展示、引用、审批卡片、Markdown、代码高亮 | — | `messages/` |
| 公共界面、图标绘制、面板、通知、动效和文案 | — | `ui/` |
| 公共样式、皮肤 | — | `styles/` |

## 运行约定

- [网页入口](public/app/main.js)静态导入 Codex 模块，启动时各初始化一次。Codex 专属样式按权限、审阅、侧聊、子代理的顺序放在 [base.css](public/app/styles/base.css) 末尾。页面依次加载 `base.css` 和 [skins.css](public/app/styles/skins.css)，两者都加入服务端的版本清单。
- 个人请求直接使用 `/api/rpc`，团队请求追加 `workspace`。由 [应用模块](lib/application.js) 直接创建一个 [Codex 连接](lib/connection/codex.js)，通过 `codex app-server --stdio` 通信。禁止用请求参数或配置拼接模块路径。服务端实现不得放入 `public/`。
- 团队侧栏的自建文件夹由所有工作空间共用，按配置动态读取，新增工作空间自动继承，禁止写死名称或数量。折叠状态和「本机默认」只在同一浏览器的团队入口共用。对话、置顶、附件和草稿仍按工作空间隔离。首次合并先用 [迁移命令](docs/operations.md#合并团队文件夹) 预览，禁止启动时自动改写旧分组。
- 常驻服务名为 `easy-codex.service`。项目设置只读 `EASY_CODEX_*`。用到的设置若只有 `EASYTELL_*` 或 `BATON_*` 旧名，提示改名，不显示值。同名新设置即使为空也优先。传给 Codex 的子进程环境仍要过滤这三种前缀。
- 沿用 Codex 的空存储前缀、现用浏览器键名、皮肤属性、登录 Cookie 和签名规则。网页备份清单格式保持 `easy-baton-web-1`。切换前核对[数据目录与迁移](docs/operations.md#数据目录与迁移)。

### 数据目录

| 位置 | 保留规则 |
| --- | --- |
| [数据目录保护](lib/config.js) | 保护私密目录和原生库，过滤传给子进程的环境变量。发现 `data/codex` 时停止启动和新建备份，不读取旧目录内容 |
| 网页设置 | 只使用顶层 `login.json`、`team-access.json` 和 `templates.json`。遇到旧团队字段或仅在会话库中保存的模板时提示迁移，禁止自动改写数据 |
| [网页备份](lib/config.js) | 直接收录 `data/webui-library.json`、`data/webui-import.json`、`data/uploads/`、`data/templates.json`、`data/team/groups.json` 和 `data/team/workspaces/<ID>/` 内的会话索引、导入记录与附件。跳过 `data/login.json`，将 `data/team-access.json` 去除凭据并关闭访问 |
| [共享格式](public/shared/) | 保留旧附件归属、错误码和内部注记 |

- 健康检查使用 `GET /api/health`，不需要入口参数。
- Mac 专属代码全部放在 [shells/swift/](shells/swift/)。窗口布局、版本角标和系统通知引导由客户端注入。`public/` 只使用网页通用能力，不识别客户端、不预留专属元素、不依赖原生接口。客户端内部既有接口名称和事件名保持原样。

## 调整路径时

- 一次更新所有引用，移除废弃的代码入口、转发和别名，不用软链接或重定向保留旧代码路径。保留登录签名、附件归属和团队会话隔离规则。
- 核对静态导入、命令行扩展、备份入口、登录前资源、缓存版本、样式顺序和安装图标。同步更新[接入说明](README.md)、[维护指南](docs/operations.md)和相关文档链接。
- 运行一次 `npm run check` 检查语法，再运行 `npm test` 核对直接导入、团队隔离和旧数据拦截。网页路径有变更时，通过原有页面核对登录、主界面和团队工作区切换。无需新增测试文件。
- 常驻服务直接读取 `public/`。前后端联动变更先在独立目录验收，经明确同意后，等任务、待审批和队列清空，再整套切换并重启。不要擅自推送。
