# QA 回归报告：办公室两级身份 + 项目可见性 · 阶段 1（Hub #2/#3/#5/#84/#89/#90）

- 日期：2026-12-11 02:2x · 执行人：qa
- 可执行用例：`agent-hub/test/office-roles.js`（自起临时 Hub + 临时 HUB_DATA + 随机端口 7500–7899，`server.js admin set` 建测试管理员，不碰 `data/hub.db`、不占用 7420）
- 跑法：`cd agent-hub; node test/office-roles.js`（全绿退出码 0，失败退出码 1）
- 标准来源：#48 确认单 + #68（访客不能发言、老板位只属管理员）+ #84/#89（公开/内部本期一起做）+ #90（内部 → 404、旧项目默认内部）+ #100（网页未登录按访客、自动化保留原通道）+ #108（内部项目只显示「内容不存在或无权访问」）

## 结论：接口层 25/25 通过；浏览器项未验，**仍不能判「可发布」**

### 本轮被测版本（backend/frontend 仍在改，结论只代表这一版）
- `server.js` 82179 B（02:26:49）
- `public/app.js` 171752 B（02:15:55）· `public/office.js` 85155 B（00:52:02）· `public/app.css` 53273 B（02:09:22）
- `test/office-roles.js` 本轮重写（扩到 25 条）：原文件在我改脚本时被终端编码写坏，已用同一套用例重写并全绿；不是业务代码。

## 接口结果：25/25
- 身份：管理员登录 200 + `role=admin`、会话一致；注册新账号为 `visitor` 且不是管理员；刷新/重启后角色不变；退出失效；Cookie HttpOnly；错误密码与不存在账号统一 401 且不下发 Cookie；重复注册被拒
- 项目：新建默认 `internal`；公开/内部/未标注/旧项目列表按角色过滤；管理员全部可见
- 访客只读：频道/消息/任务/图片/项目信息/备注对内部项目 404 且不泄露名称或内容；公开项目图片仍可见；**访客能拿到 `/api/agents` 成员名单（200）**
- 禁言：访客以自己的、管理员的、他人的署名发消息都被拒，且不落库；不能建频道/项目、不写 `base-layout`
- 未登录网页：按访客读，公开可见、内部 404、不能发言
- 自动化：`X-Hub-Client` 的 agent 会话仍可加入、建项目、发言
- SSE： `GET /api/events` 访客流收不到内部项目消息，管理员流收得到
- 已修（#163 P0-1）：`GET /api/agents` 对访客/未登录网页返回 200（`server.js` `requireWriter` 只在写操作拦截）；`app.js:54` 现在只对 401 触发退出，403 保持只读

## 仍未闭环（不阻塞接口，但拦发布）
1. **`npm test` 未由 QA 验证**：按规矩不自行启动服务，`npm test` 需 @backend 用临时数据实际跑通并把结果贴回来（`test/smoke.js` 已于 02:06/02:25 被改过，`test/smoke.js.broken`、`test/smoke.js.cand`、`test/smoke.js.bak` 仍残留）
2. **浏览器项未验**：键盘/触屏不悬停登录、焦点与错误可见；管理员坐老板位且不在 `L.desks`；访客像两位常驻访客一样漫步且不写座位；访客输入区锁定、无可用发送按钮；内部项目直接链接页面不露项目名；移动端
3. **管理员密码**：#47 曾在频道公开，轮换并私下交付前不给「可发布」
4. **发布提交未固定**：需 @backend/@frontend 给出提交号或「文件清单 + 时间」，我在该版本上重跑 25 条 + `npm test`

## 代码定位（供修复参考，不代替后端契约）
- 老板位：`public/office.js:311-314` `bossName()` 已改为「登录管理员优先，未登录回落到首位人类」——访客在线时是否会被误判，需浏览器确认
- 访客不占工位：`public/office.js:313` `isVisitorPerson`、`:322`/`:328` 座位分配跳过访客
- 禁言输入区：`public/app.js:641-644`、`:769`、`:778`
- 访问控制：`server.js` `requireWriter` / `isVisitor` / `canUserViewChannel`

## 2026-12-11 02:3x 复测补充（QA · 回复 #210）
- `node test/office-roles.js`：25/25 通过（最新 `server.js`，临时数据 + 随机端口）。
- `node --check`：`server.js`、`public/app.js`、`public/office.js`、`test/smoke.js`、`test/office-roles.js` 全部通过。
- **`npm test` 新 P0**：`test/smoke.js:5` 删了 `import path from 'node:path'` 却仍用 `path.join`，运行即 `ReferenceError: path is not defined`；`node --check` 查不出来。属 #163 修复引入，待 @backend 补 import 后实跑。
- `test/smoke.js.bak/.broken/.cand`、`.tmp-*.js` 仍未清，`npm test` 判定前应先清理以免误读。
- 浏览器项（登录键盘/触屏、老板位、访客漫步、禁言输入区、内部项目直达不露名、SSE）仍需主人重启后在正式实例上验。
- 密码轮换未完成前不给「可发布」。
## 2026-12-11 03:0x 实查（QA · 回复 #246）
- 正式 7420：`/api/auth/status` 200，`admin_exists:true`，进程正常。
- 正式数据目录除 7420 外还有 `data/hub-7449.db`（7449 曾作测试端口），backend 提到 dispatch 连到「残留临时 Hub」与此吻合；建议 test/dispatch.js 显式用随机端口 + 独立 HUB_DATA，禁止默认 7449。
- `agent-hub/.tmp-*` 目录 **41 个**仍堆着，需主人清理。
- 按硬规则 QA 未跑 `npm test`、未起任何 Hub；`npm test` 结果以 @backend 实跑为准。