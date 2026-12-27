# Easy Codex 项目约定

## 文件归属

每个文件只有一个归属。先看是否专属于 Codex，再看谁使用它，最后按功能选择目录。新文件优先放入已有分类。确实出现新功能边界时，再建目录并更新本页。目录和模块名用小写英文，多个单词用短横线连接。不要建 `misc/`、`other/`、`utils/` 等杂项目录。

| 位置 | 允许放置的内容 |
| --- | --- |
| `test/` | 项目正式属性测试，由 `npm test` 运行。只使用生成的数据，不连接真实 Codex 进程、个人会话库和常驻服务 |
| 项目根目录 | `server.js`、`package.json`、`AGENTS.md`、`README.md`、`LICENSE`、`.gitignore` 和本机部署配置。其余文档放 `docs/`，维护脚本放 `scripts/`，运行数据只放 `data/` 或配置的私有位置 |
| `lib/` | 只在本层放 `application.js`，负责连接各模块和处理网页请求。其余服务端代码按下表分组 |
| `public/` | 唯一网页静态目录。本层只放 `index.html`、`manifest.webmanifest`、`sw.js` 和 `agents/`、`app/`、`shared/`、`assets/` 四个子目录。离线脚本在根路径服务整个站点 |
| `public/app/` | 本层只有主页面入口 `main.js` 和登录入口 `login.js`。公共网页功能按下表分组 |
| `public/shared/` | 只收录前后端都实际使用、可公开的共用逻辑，例如消息、错误、媒体地址和附件路径处理。不得读取服务端文件、凭据或浏览器页面状态 |
| `public/assets/` | 图片等静态资源。网站图标和安装图标统一放 `icons/` |
| `shells/swift/` | Mac 客户端的 `Info.plist` 和 `build.sh`。原生代码放 `sources/`，仅由客户端注入的脚本和样式放 `resources/`。`build/` 只放本机构建产物，不提交 |

## 公共功能放在哪里

| 职责 | 服务端 `lib/` | 网页 `public/app/` |
| --- | --- | --- |
| 配置、旧数据路径保护、备份范围 | `config/` | — |
| 登录、密码、请求权限 | `security/` | `login.js` |
| 连接、消息协议、事件和状态同步 | `connection/` | `connection/` |
| 会话、分组、搜索、历史、归档和导出 | `threads/` | `threads/` |
| 团队授权和团队工作区 | `team/` | `workspace/` |
| 目录、工作区和文件访问 | `workspace/` | `workspace/` |
| 图片、视频、附件 | `media/` 处理媒体，`workspace/` 处理文件访问 | `media/` |
| 输入框、模型、草稿、快捷指令、待发队列 | `threads/` 管理任务队列 | `composer/` |
| 消息展示、审批卡片、Markdown、代码高亮 | — | `messages/` |
| 公共界面、图标绘制、面板、通知、动效和文案 | — | `ui/` |
| 公共样式、皮肤 | — | `styles/` |

## Codex 专属代码

- 仅支持 `codex`。后端入口为 [lib/agents/codex/index.js](lib/agents/codex/index.js)，网页功能放在 [public/agents/codex/](public/agents/codex/)。前后端都从本地登记表按需加载，不能用请求参数或配置拼接模块路径。
- 公共模块按能力调用功能，不直接导入专属实现。同一功能的脚本和样式放在一起，使用相同主文件名。服务端实现不得放入 `public/`。
- 常驻服务名为 `easy-codex.service`。同名设置优先读取 `EASY_CODEX_*`，依次兼容 `EASYTELL_*` 和 `BATON_*`。传给 Codex 的子进程环境要过滤这三种前缀。
- 沿用 Codex 的空存储前缀、浏览器键名、皮肤属性、登录 Cookie 和签名规则。网页备份清单格式保持 `easy-baton-web-1`。迁移前核对[旧数据兼容](docs/operations.md#旧数据兼容)。

### 运行入口和历史数据

| 登记表 | 当前运行项 | 必须保留的历史声明 |
| --- | --- | --- |
| [后端](lib/agents/registry.js) | `engines` 只加载 Codex | `agentData` 中全部私有目录、子进程环境过滤、原生库和网页备份范围，以及旧登录、端口、模板和请求字段规则 |
| [网页](public/agents/registry.js) | `loaders` 只加载 Codex 功能 | 旧附件归属、错误码、内部注记和导出时须遮掉的本地引用格式 |

- 历史声明必须能独立读取。网页登记表同时供服务端读取，不得访问页面、凭据或本机配置。[目录保护](lib/config/agent-compatibility.js)和[备份](lib/config/web-data.js)继续使用完整的后端声明。
- Mac 专属代码全部放在 [shells/swift/](shells/swift/)。窗口布局、版本角标和系统通知引导由客户端注入。`public/` 只使用网页通用能力，不识别客户端、不预留专属元素、不依赖原生接口。客户端内部既有接口名称和事件名保持原样。

## 调整路径时

- 一次更新所有引用，移除废弃的代码入口、转发和别名，不用软链接或重定向保留旧代码路径。历史数据、登录和权限兼容规则继续保留。
- 核对静态导入、动态加载、命令行扩展、备份入口、登录前资源、缓存版本、样式顺序和安装图标。同步更新[接入说明](README.md)、[维护指南](docs/operations.md)和相关文档链接。
- 运行一次 `npm run check` 检查语法，再从登记表实际加载受影响的入口。网页路径有变更时，通过原有页面核对登录、主界面和团队工作区切换。无需新增测试文件。
- 常驻服务直接读取 `public/`。前后端联动变更先在独立目录验收，经明确同意后，等任务、待审批和队列清空，再整套切换并重启。不要擅自推送。
