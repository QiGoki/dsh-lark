---
name: lark-group-mention
description: Use when the user wants ONE specific Feishu group chat to get bot replies only when the bot is @-mentioned (per-group require-mention), while other groups keep replying to every message. Manages $DSH_HOME/lark-patch/mention-only-groups.json through scripts/mention-only.mjs — takes effect on the next message, with no dsh restart, no plugin reload and no Feishu reconnect.
---

# 飞书群级「必须 @ 才回复」

## 结论先说

这个需求**不需要重启 dsh、不需要重载插件、不需要重连飞书**。

插件对每条入站消息读取数据文件：

```
$DSH_HOME/lark-patch/mention-only-groups.json      # 例：["oc_xxx","oc_yyy"]
```

规则：`chatType === 'group'` 且 `chatId` 在列表里 且 消息没有 @ 机器人 → 直接忽略（不回复、不写会话）。
文件改完**下一条消息即生效**（插件按 mtime 缓存，只在文件变化时重读）。

前提：`profiles/web/cordis.patch.yml` 里 `requireMention` 必须是 `false`。
若为 `true`，**所有**群都会要求 @，群列表就失去意义（那是全局开关）。

> 兼容旧配置：`cordis.patch.yml` 里也可以写 `mentionOnlyChats: [oc_xxx]`，
> 两份来源取并集；但配置改动属于 profile 变更（Loader 热重载，lark 会断连几秒），
> 所以**新增群优先用数据文件**。

## 步骤 1：拿到群 chat_id（`oc_` 开头）

让用户在目标群里 @ 机器人 发一句话，然后读日志：

```powershell
Select-String -Path C:\Users\65405\.dsh\dsh-web.log -Pattern '\[dsh-lark\] inbound chat=' | Select-Object -Last 5
```

日志行形如：

```
[dsh-lark] inbound chat=oc_78b64b17... type=group thread=- mentioned=true
```

`type=group` 就是群；`mentioned` 表示这条消息是否 @ 了机器人。
（日志被重启清空时，可看 `~/.dsh/lark-patch/mention-chat.json`、`last-chat.json` 里最近记录的 chatId。）

## 步骤 2：改列表

```powershell
node <repo>/scripts/mention-only.mjs list
node <repo>/scripts/mention-only.mjs add    oc_78b64b178296ca0eb925b2c87fc19a17
node <repo>/scripts/mention-only.mjs remove oc_78b64b178296ca0eb925b2c87fc19a17
```

（本机通常也有副本：`C:\Users\65405\.dsh\lark-patch\mention-only.mjs`。）
也可以直接编辑该 JSON 文件（UTF-8、无 BOM、数组）。改完**不要重启**。

## 步骤 3：验证（三条都要）

1. 在该群发一条**不 @** 的消息 → 机器人不回复，日志出现：
   `dsh-lark: mention-only chat oc_xxx: ignored a message without an @ to the bot`
2. 在该群 **@ 机器人** → 正常回复
3. 在别的群（不在列表）或私聊 → 照常回复（不受影响）

## 边界与坑

- DM（`type=p2p`）永远不受影响。
- 删掉文件或清空数组 = 所有群恢复「不 @ 也回复」。
- 别把 `cordis.patch.yml` 的 `requireMention` 当成本功能开关：它是全局的。
- 本 skill 只改数据文件，**任何情况下都不要为此重启 dsh**。
- 详见仓库 `docs/per-group-mention.md`。
