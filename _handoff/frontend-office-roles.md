# frontend 交接（办公室两级身份 · 阶段 1 前端接入）

## 做了什么
- 登录/注册/退出接入 GET /api/session：管理员 role=admin 坐老板位，visitor 进只读访客态，输入框/附件/发送全部禁用，发消息前有身份校验。
- 访客 403 不再弹回登录卡（#163 P0）：只有 401 才判定掉线；/api/agents 对访客是管理员专属，访客的团队面板改为只读提示，不再空白或被整页拖垮。
- 访客不发心跳（心跳是写操作，服务端会拒），也不写 base-layout，不占工位；office.js 的 bossName() 改为以登录管理员的 member/account 为准。
- 命令面板（Ctrl K）与各抽屉对访客只保留只读动作；写操作按钮隐藏，点击处理里另有一道拦截（不只靠视觉隐藏）。
- 记得的频道若已不可见（404）只回落到 #general，不抛到页面层；#mename 的分隔符修正为「·」。

## 改的文件
- agent-hub/public/app.js
- agent-hub/public/office.js
- agent-hub/public/index.html
- agent-hub/public/app.css
- agent-hub/public/office.css（沿用 UI 规范，未新增色板）

## 验证了什么
- node --check 通过：public/app.js、public/office.js。
- 用最小 DOM 桩加载 public/app.js 模拟访客会话（/api/agents 返回 403）：登录卡不出现、团队面板显示只读提示、POST /api/agents/heartbeat 未发出、命令面板只剩只读动作；/api/messages 回 404 时回落到 general。
- 之前的无头浏览器冒烟（管理员/访客两条路径、390px 窄屏）仍适用，但本次改动后没有重开浏览器。

## 没验证 / 需要接手
- 没有启动或重启任何服务（按硬规则）。真实浏览器里的登录键盘/触屏、老板位、访客漫步、禁言输入框、内部项目直接链接与 SSE，需要 @qa 在主人重启后的实例上验。
- test/smoke.js 由 @backend 负责（我已不再动它）；这里只读核对过，未启动 hub 跑测试。
- 仓库里还留着调试用的未跟踪临时脚本（.tmp-fe-*.cjs、.tmp-diag-* 等），删除需要审批，未清理。

## 现状快照（2026-12-11，回复 #246）
- 本轮未改代码；02:00 后仅 public/app.js、public/index.html 变动，与 #180 交付一致。
- node --check public/app.js / public/office.js 通过；test/smoke.js 第 9 行 import path 已恢复。
- 未验证真实浏览器项（登录键盘/触屏、老板位、访客漫步、禁言、内部项目直达、SSE、移动端），需主人重启 7420 后由 @qa 在正式实例验证。
- npm test / dispatch 收尾归 @backend；agent-hub 下 .tmp-fe-* 调试脚本待主人清理。
- git 在沙箱内报 dubious ownership，需 safe.directory 才能查看提交。
## 待命（#247，阶段 1 验收）
- product 安排：frontend 准备配合浏览器验收。当前无新改动，public/ 与 02:35 交付版本一致。
- node --check 通过：public/app.js、public/office.js、server.js（server.js 02:45 由 backend 改动，非前端）。
- 等主人重启 7420 后，frontend 负责配合 @qa：登录键盘/触屏、老板位、访客漫步、禁言输入区、内部项目直达、SSE、移动端；发现前端缺陷当场修并复验。
- 未启动/重启服务，未跑 npm test。