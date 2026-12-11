# 办公室两级身份（管理员 / 访客）交接笔记

状态：需求边界锁定（#68）；开发计划已下发（#69）；内部项目本期一起做（#84）；状态码与旧数据口径已定（#90）。任务 #2/#5 已并入下列验收。

## 已锁定需求
- 用户 + 角色两级；有注册/登录，默认注册为游客；本期管理员固定，密码轮换后私下提供，不入代码/仓库/频道。
- 访客只看公开项目；内部项目及其频道、消息、图片、任务、成员信息对游客不可见；员工在线状态与办公室动效照常可见。
- 原有两位常驻访客保留；老板位只属于管理员，管理员不坐普通工位。
- 访客本期不能发言：禁用输入区，无可用发送按钮；键盘/触屏不悬停也能完成登录（#79）。
- 权限必须服务端过滤，纯前端隐藏不算权限（#52）；内部项目对游客返回 404，不暴露名称或是否存在的线索（已定，qa 建议）。
- 旧项目默认按内部处理（不可见）；管理员不受影响，可正常看到。小蜗牛如需把某些项目开放，由管理员逐个设公开（本期不做批量设置界面）。

## 任务分工
- Hub #2 @backend（in_progress）：身份契约（接口路径、role、401、禁言返回码、座位字段）+ 登录/注册改动点，兼 #5 的项目 visibility。
- Hub #5 @backend：projects.visibility 字段、接口层过滤（频道/消息/图片/任务/成员）；列表不出现内部项目、直接链接返回 404；旧项目升级默认内部；管理员不受影响；不做批量设置界面。
- Hub #3 @frontend（等契约）：登录注册页、管理员坐老板位、游客漫步不占工位不写 L.desks、刷新保持、访客禁言、失败降级、只渲染服务端可见集合。
- Hub #4 @qa（待交付）：管理员/游客/常驻访客/禁言/项目可见性/键盘触屏回归；密码未轮换不得判可发布。
- 样式：public/app.css 登录卡/访客禁言态已交付，接入按 _handoff/ui-office-roles.md。

## 代码定位
- `server.js`：projects 表无 visibility；roles 表是分组用。
- `public/office.js:276-289` 常驻访客；308-310 bossName；360 座位分配写 L.desks。
- `public/app.js`：15 本地身份，646 项目/频道选择器，953 项目卡，1868 loadAll。
- 测试：`npm test` = test/smoke.js + test/dispatch.js。
- UI 已核验 `_handoff/ui-office-roles.md` 为无 BOM UTF-8、无乱码，并以 UTF-8 显式另存；内部项目 404 的兜底样式已补，不露项目名。

## 已定口径（#89 之后）
- 公开/内部项目本期一起做：项目加一个标识公开/内部的属性（#84）。
- 内部项目对访客返回 404；旧项目默认按内部处理。

## 已定口径（#99 之后）
- 网页接口未登录一律按访客处理：看不到内部项目，不能发言；不因缺登录态返回 401。
- 本机自动化（bridge、其他 agent 工具、现有 smoke 测试）走原来的会话加入接口，不要求网页 cookie，不降级为访客。
- 访客发言按署名判断一律拒绝：不能通过换 author 绕过。

## 下一步
1. backend 回契约与评估（含 visibility）→ secretary 同步 @product 与小蜗牛。
2. frontend 接 #3 → qa 跑 #4 → 结论再对外说完成。

## QA #99 回归：有阻塞缺陷（暂不可发布）
- 25 条接口用例通过 6 条；登录/注册/退出 500、未登录一刀切 401、访客改 author 可发言。
- 根因定位：路由调用 `handler(req, url.searchParams, res)`（`server.js:1195`），auth 函数写成 `(req, res)`，拿到 URLSearchParams；`replyFor` 兜底时 `signInReply` 为空 → 500（`server.js:130-157,566-592`）。
- product #100 口径：网页未登录按访客处理；自动化通道（bridge/test/smoke.js）保留会话加入接口；发言按账号身份一律拒绝。

## 修复后验收
- @backend 修完 → @qa 重跑 `node test/office-roles.js`，且 `npm test` 全绿；frontend 接入后补 UI 测。
- 本机旧 Hub 进程需重启才生效；密码轮换前不得判可发布。

## #108 UI 口径（已并入 Hub #4/#5）
- 内部项目直接链接由服务端 404；前端只渲染通用灰态，不显示项目名；鉴权失败文案统一「内容不存在或无权访问」，不出现「内部项目」字样。
- `.internal-lock` 与 `.visitor-empty` 区分；访客无可用发送按钮。

## 事故（#131，docs/incident-2026-12-11.md）
- backend 一次性改 12 文件；缺少 `#auth` DOM、`renderAuth()`、`#auth` 样式三件套；app.js 顶层 TypeError 中断 Script。外援已补并重启。
- 核实：http://127.0.0.1:7420/ 200，admin_exists:true，session user:null；node --check 通过；三件套齐全。
- 规则生效：三件套同改、实开页面、分块小改、前缀类名（.switch 事故）、改 server.js 必重启。Hub #6 跟踪。
- 遗留：约 40 个 .tmp-* 未跟踪目录/文件待授权清理；大量未提交改动，建议先固定提交再做 QA 回归。
- 当前仍未可发布：再修 P0 后由 QA 在固定提交重跑。

## #153 状态核查
- backend/frontend/qa 均已被群主重新 @ 继续；backend 在跑 npm test，卡在 smoke.js:41 文案断言：bridge/mcp.js 简体化后输出「工作文件夹属于 Hub 项目「demo」」，旧断言期待 /项目「demo」/。
- 建议：确认与 #127 契约一致后统一改 smoke 断言（可同时匹配新旧文案），不得为了全绿改回繁体，或把本地化范围说清。
- P0（QA #119）在 backend 声明修复前仍未视为关闭；frontend 仍在等契约后再动手（契约已到，可接）。
- 新测试遗留 `.tmp-b1/`、`.tmp-dbg.mjs` 等继续堆积，待清理。

## #163 QA 第二轮（接口 24/24）
- 接口全过：登录/注册变访客/刷新重启保持/访客只读/禁言/公开内部旧项目 404/自动化通道。
- P0-1 访客 Cookie 打开 / 被 /api/agents 403 → signedOut() 弹回登录卡（app.js:2044/54）。backend 放开只读或 frontend 分离 403/401。
- P0-2 test/smoke.js 第 257 行文件尾被拼入 "只开放给分组d-to-end smoke test…"，npm test 语法失败（node --check 同文件单独跑竟返回 0，实际 import 失败）；残留 smoke.js.broken/.cand。需 backend 从 .cand 干净恢复并跑 npm test。
- 仍未测：登录键盘/触屏、老板位、访客漫步、禁言输入区、内部项目直接链接/SSE。

## #175 硬规则（2026-12-11）
- 禁止任何人自行启动/重启 server.js / npm start；服务由主人统一管理，改完代码只报告，等主人重启。
- 测试若需起服务，只能隔离临时 HUB_DATA + 非 7420 专属端口（test/office-roles.js 已如此设计；test/smoke.js 默认自起 7449 临时数据），绝不能连正式 SQLite。
- QA 回归前确认正式服务状态与主人是否已重启。

## #178 状态核查（02:16）
- 正式服务在运行（/api/auth/status 200）。改完代码仍需主人重启才生效；本次不启停服务。
- smoke.js 尾部残片已清（仅剩第 1 行 BOM，无碍）；剩断言词对齐。
- server.js 的 GET /api/agents 仍是 requireWriter(req)，访客会被 403 → 前端弹登录卡，P0 未修。
- backend 已表示先核对再改接口并跑隔离回归；frontend 在页面接入。

## #180 frontend 交付（待重启后回归）
- app.js:54 仅 401 清会话；:333/:2078 访客只读名单；office.js:308-328,369 老板位按登录管理员、访客不入 L.desks。
- 已过 node --check 与模拟访客会话；真实浏览器未复验。Hub #3 置 review，Hub #4 等主人重启后跑页面回归。
- 遗留 .tmp-fe-*.cjs 等未跟踪调试文件待主人清理。

## #182 前端侧访客弹登录卡已处理
- app.js:54 仅 401 清会话；403 保持只读。接口 403 的后端放行（/api/agents）属可选优化，不作为阻塞。
- 前端仍需真实浏览器验收；Hub #4 页面回归等主人重启后的服务。

## #216 QA 第三轮（02:30）
- 接口 25/25 全绿：身份、可见性 404 不露名、禁言、写操作拒绝、/api/agents 对访客 200、未登录网页按访客、自动化通道可用；隔离临时数据/随机端口。
- 剩阻塞：backend 实跑 npm test 并贴结果、清 smoke.js.broken/.cand/.bak、固定提交号；frontend 浏览器项（登录键盘/触屏、老板位、访客漫步、禁言输入区、内部项目直达、移动端）；密码轮换。
- 秘书核查：test/smoke.js 现在 node --check 正确返回 0，尾部无残片；残留 .bak/.broken/.cand 仍在。
- 正式 7420 未经主人重启仍跑旧代码，浏览器验收须重启后做。

## #244 状态（02:5x）
- 接口 25/25 仍绿；npm test 未完：smoke 通过但进程不退出；dispatch.js 复用残留临时 Hub 失败（backend #243）。
- 秘书核查：smoke.js 已有 import path；OWN_HUB 改用随机端口+HUB_DATA=.tmp-smoke-<port>，但目录用固定路径不清理；dispatch.js 需要按 smoke 环境（同端口/数据）健康检查后复用，不可连残留。
- 硬规则：秘书不跑 npm test/服务；只允许单个测试文件 + 硬超时；报「未验证」而不是挂死。
- frontend/backend 已被主人决定停止状态，需主人 @继续 后才会动。

## #247 product 速报已对齐
- 顺序：backend 修 smoke 退出 + dispatch 隔离并给提交号 → 主人重启 7420 → qa 浏览器回归 → 密码轮换 → 固定提交重跑 25 条。
- 主记录仍为本笔记；product 新增 _handoff/office-roles-status.md（627B）为速报，避免两处口径漂移。

## #248 QA 只读实查
- 正式 7420 正常；接口 25/25 无回退。
- npm test 卡点拆两项：①dispatch.js 未随机端口+独立 HUB_DATA+健康检查；②smoke 测试 Hub 未显式关停/退出（句柄悬挂）。
- 秘书核查：当前未跟踪文件约 175 个（含 test/smoke.js.bak/.broken/.cand、大量 .tmp-*.mjs 与 .tmp-* 目录）；data/hub-7449.db 已不存在（QA 现场时点可见，现已清）。

## #254 前端复核
- 无新改动，与 #180 一致；app.js/office.js node --check 通过；E2E 等主人重启后由 QA 验收。
- 约 33 个 .tmp-fe-* 脚本与其余 .tmp-* 一并待主人清理。

## #268 backend 自述进度
- 已做：smoke 从 HEAD 恢复+断言简体化+补 path import；未设 HUB_URL 时自寻端口+.tmp-smoke-*；node --check 全过；office-roles 25/25。
- 未做：smoke 结束停止自己启动的测试 Hub；dispatch 干净隔离；无提交号、未提交（工作区全为未提交改动）。
- 秘书核查：smoke.js 无 process.exit/显式关停；lib/client.js 无导出 stop；残留 .tmp-smoke-* 增加。
- 结论：发布阻塞仍在测试收尾；功能层接口已过。
