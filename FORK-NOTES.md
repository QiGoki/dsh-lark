# fnOS / dsh 0.2.x 兼容分支（fnos-0.2.2-compat）

> **功能新增（2026-12-07 晚）**：按群「必须 @ 才回复」已并入本分支。
> 实现：`src/group-policy.ts`（数据文件 `$DSH_HOME/lark-patch/mention-only-groups.json`，
> 每条消息按 mtime 读取，改完即生效、无需重启）＋ `src/channel.ts` 的
> `mentionOnlyChats`（配置兼容）+ 过滤；工具有 `scripts/mention-only.mjs`，
> 技能在 `skills/lark-group-mention/SKILL.md`，说明在 `docs/per-group-mention.md`。
> 注意：`requireMention` 必须保持 `false`，否则所有群都要求 @。

这是 [sugarforever/dsh-lark](https://github.com/sugarforever/dsh-lark) 的 fork，目标是让插件在
**DeepSeek Harness 0.2.x**（本机为 `0.2.2-rc.5`）上继续可用。

上游 0.2.6 只声明支持 dsh `^0.1.0-rc.7 || ^0.1.2-rc.1`，且 dsh 0.2 移除了
`settings.register()`，所以原包会被兼容性检查禁用，或启动即报
`TypeError: settings.register is not a function`。

## 本分支相对上游的改动

| 文件 | 改动 | 原因 |
|---|---|---|
| `package.json` | 增加 `engines.dsh` 范围；放宽 dsh peer 范围；删除 `dsh.client` | 兼容门以 `engines.dsh` 为准；客户端模块基于 0.1.x API，在 0.2.x 只会停在 waiting for activation |
| `src/index.ts` | `settings.register(...)` → 只读 `{ get: () => rawConfig, watch: noop }` | 0.2.x 以 profile patch 的 entry config 作为设置来源 |
| `src/channel.ts` | 收到消息先加 `Typing` 表情，回复后移除 | 恢复「正在处理」反馈（需 `im:message.reaction` 权限） |
| `src/harness.ts` | `create()` 遇到 `already exists` 时回退 `resume()` | 会话在磁盘上但 `sessionPersistence.list()` 未列出时，避免整条消息失败 |

## 已知限制

- 插件的自定义设置页不再可用（依赖已移除的 `settings.mutate()`）。配置请直接改 profile 的
  `cordis.patch.yml` 中 `lark-channel` 条目，保存后 HMR 自动重载。
- 未改 `client/` 源码；如需网页设置页，需按 0.2.x 的 client API 重写。

## 构建

```sh
npm install
npm run build   # 产出 lib/ 与 client/
```

## fnos: 2026-12-07 手工补丁（lib 领先于 src，重要）

本仓库当前 lib/index.js 是**手工补丁产物**（rev5），src/ 只回填到 rev3。直接使用编译产物没问题；
但如果你执行 `npm install && npm run build`，tsdown 会用落后的 src 重新生成 lib，**会丢掉下面两项**：

| 能力 | lib 里有 | src 里有 |
|---|---|---|
| 入站飞书图片 → Harness attachment（messageResource.get） | ✅ | ✅ |
| 出站回复里的本地图片 → 飞书 image 消息 | ✅ | ✅ |
| ask_user_question → 交互卡片（抢 user-questions/request waterfall、cardAction 回调、关 chatQueue） | ✅ | ❌ 未回填 |
| 记录最近 chat_id 供重启后主动通知 | ✅ | ❌ 未回填 |

所以：**别直接 build**，要么用仓库里的 lib（或 release 的 tgz），要么先把 rev4/rev5 的改动回填 src 再 build。
使用时还需要：profile 的 `cordis.patch.yml` 里配 lark-channel（appId/appSecret/workspace），以及飞书侧权限/回调订阅。

## 更正（2026-12-07 14:03）：lib 已与 src 同步，可直接构建

上面的警告已**失效**：rev4-rev7（图片下载修复、ask_user 卡片、chat 记忆、chatQueue/去重调整）
已全部回填到 `src/`（新增 `src/questions.ts`），`lib/index.js` 现在就是 `npm run build` 的产物。

他人拉取后可直接：

`
npm install
npm run build        # tsdown + tsc 类型检查 + client bundle
npm pack --ignore-scripts
# 然后 dsh plugin --profile web add file:./sugarforever-dsh-lark-0.2.6.tgz
`

构建验证：lib/index.js 35951 字节，功能标记（downloadInboundImage / streamResultToBuffer /
messageResource / buildQuestionCard / attachQuestionBridge / handleCardAction / rememberChat /
chatQueue disabled）齐全，import 通过。
> **功能新增（2026-12-07 16:10）**：文件附件与引用消息。src/harness.ts 新增 `materializeResources`（文件走 `attachments.saveFile` + `fileHostPath`，文本里给出本地路径）与 `fetchQuotedContext`（按 `parent_id` 回读被引用消息的文本/图片/文件）。文档：`docs/attachments-and-quotes.md`。

