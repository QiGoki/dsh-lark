# 按群「必须 @ 才回复」（per-group require-mention）

## 目标

同一个机器人：
- **A 群**：只有被 @ 时才回复，普通聊天不插话
- **其它群 / 私聊**：照常回复（不 @ 也回）

## 设计

飞书把「群里所有消息」推给应用，靠的是应用级权限（`im:message.group_msg`）；
应用级权限**没有群粒度**。SDK 的 `PolicyConfig.requireMention` 也只有全局开关。
所以「按群」只能在插件侧做：消息进入插件后，按 `chatId` 决定是否处理。

```
飞书消息 ──▶ LarkChannel(NormalizedMessage: chatId, chatType, mentionedBot)
              │
              ├─ chatType==='group' && chatId ∈ mentionOnly  && !mentionedBot  →  忽略
              └─ 其它                                                            →  正常回复
```

`mentionOnly` 有两个来源，取并集：

| 来源 | 位置 | 生效方式 |
|---|---|---|
| 数据文件（推荐） | `$DSH_HOME/lark-patch/mention-only-groups.json` | **下一条消息即生效**，无需重启/重载/重连 |
| 配置项（兼容） | `cordis.patch.yml` 的 `lark-channel.config.mentionOnlyChats` | profile 配置变更 → Loader 热重载，lark 断连数秒 |

数据文件按 mtime 缓存读取，只在文件变化时重新解析；文件缺失或损坏等价于空列表
（即所有群都不要求 @），因此**删文件就是回滚**。

> ⚠️ 全局 `requireMention` 必须保持 `false`。若为 `true`，所有群都会要求 @，
> 群列表就失去意义（这是配置层面的全局开关，不是本功能的一部分）。

## 操作

```powershell
# 查看
node <repo>/scripts/mention-only.mjs list

# 增加 / 移除
node <repo>/scripts/mention-only.mjs add    oc_78b64b178296ca0eb925b2c87fc19a17
node <repo>/scripts/mention-only.mjs remove oc_78b64b178296ca0eb925b2c87fc19a17

# 等价的直接编辑（UTF-8、无 BOM）
'["oc_78b64b178296ca0eb925b2c87fc19a17"]' | Set-Content ~/.dsh/lark-patch/mention-only-groups.json -Encoding utf8 -NoNewline
```

注意：PowerShell 的 `Set-Content -Encoding utf8` 在 Windows PowerShell 5.1 会写 BOM；
插件读取端已做 BOM 容错，但脚本 `mention-only.mjs` 写入始终不带 BOM，优先用它。

## 如何拿到群 chat_id

1. 在目标群里 @ 机器人 发一句；
2. `Select-String -Path ~/.dsh/dsh-web.log -Pattern '\[dsh-lark\] inbound chat=' | Select-Object -Last 5`
3. 形如 `[dsh-lark] inbound chat=oc_xxx type=group thread=- mentioned=true`。

## 验证

| 操作 | 期望 |
|---|---|
| 列表内群，**不 @** 说话 | 无回复；日志 `dsh-lark: mention-only chat oc_xxx: ignored a message without an @ to the bot` |
| 列表内群，**@ 机器人** | 正常回复 |
| 不在列表的群 / 私聊 | 照常回复 |
| `curl http://127.0.0.1:3080/dsh-lark/status` | `{"state":"connected"}` |

## 排错

| 现象 | 检查 |
|---|---|
| 列表内群不 @ 也回复 | ① `cordis.patch.yml` 的 `requireMention` 是否被改回 `true`（全局会放开/收紧）；② 数据文件路径是否一致（`DSH_HOME` 可能被改写）；③ 插件进程是否是含该功能的 build（日志里应有 `[dsh-lark] inbound chat=` 行） |
| 群消息完全收不到（连 @ 都没有） | 飞书侧权限/事件订阅问题，与本报无关 |
| 改了文件没生效 | 确认文件是 JSON 数组、UTF-8；mtime 必须变化；确认改的是 `$DSH_HOME` 指向的那份 |

## 给 agent 的 skill

仓库内 `skills/lark-group-mention/SKILL.md` 是本功能的操作手册。装到 DSH：

```powershell
# 复制（或建立目录联接）到 DSH 的技能目录
Copy-Item -Recurse -Force <repo>\skills\lark-group-mention ~\.dsh\skills\
```

之后用户说「把这个群设成必须 @」时，agent 会加载该 skill 并按步骤执行。
