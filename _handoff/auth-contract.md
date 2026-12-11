# 身份 / 登录 / 可见性接口契约（backend 已于 #50 交付）

Cookie：`hub_session`（HttpOnly, SameSite=Lax, 30 天）。前端直接 fetch + `credentials: 'same-origin'` 即可，不需要读 token。

## 身份接口
| 路径 | 入参 | 出参 | 错误码 |
|---|---|---|---|
| `GET /api/session` | 无 | `{ user: null \| { id, account, role: 'admin'\|'visitor', member } }` | 200 |
| `GET /api/auth/status` | 无 | `{ admin_exists: boolean }` | 200 |
| `POST /api/auth/register` | `{ account, password }` | 用户对象 + `Set-Cookie` | 400 账号格式/密码少于 8 位；409 账号已存在 |
| `POST /api/auth/login` | `{ account, password }` | 用户对象 + `Set-Cookie` | 400 缺字段；401 账号或密码错误 |
| `POST /api/auth/logout` | 无 | `{ ok: true }`，清 Cookie | 200 |

`account` 2–64 位，允许 `a-z 0-9 _ . @ + -`（会转小写）；`member` 是办公室里的成员名（目前等于 account）。
未设置管理员时首个注册账号成为 admin，其余注册一律 visitor（见交接笔记的风险提示）。

## 可见性（签名 visitor）
- `GET /api/projects`：只返回 `visibility='public'` 的项目；项目对象新增字段 `visibility: 'public'|'internal'`，默认 `internal`，管理员在 `POST /api/projects` 传 `visibility:'public'` 设为公开。
- `GET /api/channels`：过滤掉内部项目的频道（公共频道 #general/#tasks/#日程 仍可见）。
- `GET /api/messages?channel=...`：内部项目频道返回 403。
- `GET /api/search`：只搜可见频道（下推到 SQL），内部项目消息不会出现。
- `GET /api/tasks`：只返回可见频道的任务。
- `POST /api/messages`：签名 visitor 返回 403（只读，待小蜗牛确认口径）；管理员/未签名 agents 正常。
- 所有管理写操作（频道、项目、tasks、roles、notes、dispatch、schedules、settings、base-layout）签名 visitor 返回 403。
- 未签名的请求（AI agents / MCP / 旧客户端）行为与改动前一致。

## 前端需要做
1. 启动时 `GET /api/session`；`user.role === 'visitor'` 时进入只读访客态（输入框禁用、不显示管理入口）。
2. 管理员座位：用 `user.member` 替代 `bossName()` 的首个人类成员推断（当前 `public/office.js:308-310`）。
3. 访客渲染为漫步者，不占 `L.desks`、不写 base-layout（对齐 `npcs()`）。
4. 项目卡片/频道列表直接使用接口结果即可，后端已过滤；勿在签名访客态调用 `/api/projects/info` 读内部项目。