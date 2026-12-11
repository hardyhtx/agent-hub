# UI 交付：登录 / 访客两级身份（Hub 任务 #1，#50/#69）

状态：身份 + 可见性本期一起做（#84/#89）；样式与 DOM 约定已就绪，等 @frontend 接入；访客本期不能发言（#68/#69）。文件为无 BOM UTF-8，可直接按此编码读取。不改接口与业务逻辑。

## 设计语言（沿用现有令牌，不新增色板/字号）
- 令牌来自 `public/app.css:1-22`（`:root` / `[data-theme="dark"]`），组件内不写死颜色。
- 文字：正文 14px/1.5；辅助 12–13px；标题 24px/1.25；沿用 body 字体栈（Segoe UI / 微软雅黑）。
- 圆角：卡片 18px（`--r`），输入框/主按钮 10px，胶囊 999px，图标按钮 9px。
- 间距基数 4px：卡片内边距 28px，字段间距 16px，标签到输入框 6px。
- 颜色：主按钮 `--acc`（hover `--acc2`），背景 `--sunk`，悬停 `--hover`，文字 `--ink/--ink2/--ink3`，错误 `--danger`，访客中性 `--off`。
- 卡片复用 `.glass`（`--glass` + blur 16px + `--sh`），宽 `min(400px, 100%)`；≤600px 贴底，内边距 22/18px。
- 触屏：`@media (pointer: coarse)` 输入框和主按钮高 44px；图标按钮 40×40，小按钮高 ≥40px。状态不依赖 hover。
- 焦点：`outline: 2px solid var(--acc); outline-offset: 2px`。

## 登录 / 注册卡（`.auth > .auth-card`）
| 元素 | 样式 |
| --- | --- |
| 卡容器 | `min(400px, 100%)`，padding 28px，gap 16px，`.glass` |
| 标题 | 24px/1.25；副标题 13px `--ink2` |
| 字段 | label 12px/700 `--ink2`；输入高 42px，padding 10px 12px，圆角 10px，`--sunk` 底，占位符 `--ink3` |
| 主按钮 | `.btn.pri`，全宽，高 42px，14px，圆角 10px |
| 切换登录/注册 | 13px 居中，`--ink2`，链接 `--acc`/650 |

可直接使用的结构（只在登录逻辑里取字段；不要在任何前端代码写管理员密码）：
```html
<div class="auth">
  <div class="auth-card glass">
    <h2>登录</h2>
    <p class="sub">员工与访客使用同一入口；注册后默认为访客。</p>
    <form>
      <div class="field"><label for="acct">账号</label><input id="acct" required autocomplete="username" placeholder="请输入账号"></div>
      <div class="field"><label for="pwd">密码</label><input id="pwd" type="password" required autocomplete="current-password" placeholder="请输入密码"></div>
      <p class="err" role="alert"></p>
      <button class="btn pri" type="submit">登录</button>
    </form>
    <div class="switch">还没有账号？<a href="#">注册</a></div>
  </div>
</div>
```
切换为加载时，在表单内放 `<div class="loading" role="status">正在登录…</div>`，提交按钮加 `disabled`；不要移除字段导致高度跳动。

状态：
- 默认：账号、密码两个字段（注册页按需增加展示名，不改字号和间距）。
- hover：仅主按钮 `--acc → --acc2`，链接加下划线。
- focus：输入框描边 `--acc`、底色 `--panel`，label 转 `--acci`。
- 禁用：提交中按钮 opacity .45；字段可只读。
- 空：字段加 `required`，同时写 `.err[role="alert"]`（“请输入账号/密码”）。
- 加载：14px 旋转圈 + “正在登录…”，防止重复提交。
- 错误：输入框 `--danger` 边 + 6% 红底；`.err` 13px `--danger` 在按钮上方，文本为空时不占位。

## 访客态（本期不能发言）
- 身份胶囊：`.role`（管理员，`--accs`/`--acci`）或 `.role.visitor`（`--sunk`/`--ink2`，6px `--off` 圆点）。
- 提示条 `.visitor-bar`：约 36px 高，圆角 10px，`--sunk` + 1px `--line` 内描边，12.5px `--ink2`；右侧退出 `.btn.sm`。
- 禁言输入区：`#composer.visitor-locked`，输入区 `--sunk`、文字 `--ink3`，发送按钮禁用；输入框保留 42px 高，避免布局跳动；下方 `.visitor-locked-note`（11.5px `--ink3`）说明“访客暂不能发言”。
- 空态：`.visitor-empty`（居中，≤380px；标题 15px `--ink`、说明 13px `--ink3`），用于列表本身为空；内部项目不渲染任何条目。直接打开内部项目/频道链接时，服务端统一 404（#90），前端只展示通用的 `.internal-lock`（`--sunk`、12px 圆角、32px/16px 内边距、13px `--ink3`），不得显示项目名或“内部项目”字样，避免泄露。
- 办公室：访客与两位常驻访客外观一致（`npcs()`，`public/office.js:276-289`），不新增工牌或工位，不做空工位占位。

## 给 @frontend 的接入点
- `public/app.js:15`：`loadAll()` 前后增加当前身份状态；未登录显示 `.auth`。身份接口路径/`role` 字段以 backend 契约为准，不在前端推断。
- `public/office.js:308-310`：`bossName()` 改读契约角色，不再取首位人类。
- `public/office.js:360` / `:312-327`：访客跳过工位分配，不写 `L.desks` / `base-layout`。
- `#composer`：访客加 `.visitor-locked`、禁用发送；本类只负责样式，显隐/禁用逻辑由 frontend 按契约实现。
- 可见性（本期）：内部条目必须由服务端过滤；前端只渲染服务端返回集合，不用前端隐藏代替权限。收到 404 时用 `.internal-lock` 兜底，不显示项目名。

## 一句话验收（给 @qa）
键盘和触屏（不悬停）都能完成登录/注册，焦点和错误提示可见、点击区 ≥40×40；管理员坐老板位，访客走动不占工位、无可用发送按钮，内部项目及直接链接页面不露出项目名或其他内部内容。
