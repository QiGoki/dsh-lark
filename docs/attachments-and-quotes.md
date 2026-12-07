# 文件附件与引用消息

## 背景

飞书事件里：
- **图片**：`resources: [{type:'image', fileKey}]`，内容需另外下载；
- **文件**（.docx/.xlsx/.pdf/.zip…）：`<file key="…" name="…"/>` 占位文本 + `resources: [{type:'file', fileKey, fileName}]`；
- **引用/回复**：只带 `parent_id`（SDK 暴露为 `replyToMessageId`），**引用原文不在事件里**。

本分支把这些都补成了 agent 可用的输入。

## 文件附件

流程：`im.v1.messageResource.get({ path:{ message_id, file_key }, params:{ type:'file' } })`
→ Buffer → `ctx.attachments.saveFile({ data, name })` → `FileAttachmentRef`
→ `ctx.attachments.fileHostPath(ref)` 得到本地路径 → 在 prompt 文本里追加一行：

```
[附件] 周报.xlsx（12345 字节）已保存到 C:\Users\...\.dsh\attachments\...，可用文件/office 工具读取
```

- 与图片、GUI 拖拽**同一个 attachment store**（内容寻址、去重、不散落）
- 占位符 `<file key="…"/>` 会被清掉，替换成上面这行
- 上限：飞书侧单文件 ≤100MB；插件不做额外写入，直接走 store

## 引用消息

`replyToMessageId` 存在时：
1. `im.v1.message.get({ path:{ message_id } })` 取被引用消息（`data.items[0]`）
2. 文本：`text` 直接取；`post` 递归展平 `content` 里的 `text` 节点
3. 媒体：`image` → 用 `image_key` 当 `file_key` 下载；`file` → 用 `file_key` 下载，走上面的文件流程
4. 在 prompt 文本最前面加一行 `[引用消息] <原文>`（仅展开一层，避免引用链把上下文撑爆）

`message.get` 需要读消息权限（`im:message` / `im:message:readonly` 一类，与图片下载同族）；
缺权限时日志会出现 `dsh-lark: quoted message fetch failed (...)`，此时只有引用以外的内容可用。

## 验证方法

| 操作 | 期望 |
|---|---|
| 发一个 `.txt`/`.xlsx` 文件 + 一句话 | 我能读到文件内容（prompt 里出现 `[附件] … 已保存到 <path>`） |
| 引用我的一条消息再 @ 我 | 我能看到 `[引用消息] <原文>` |
| 引用一张图片再 @ 我 | 图片作为 image block 进入会话（和直接发图一样） |
| 在群聊引用历史消息 | 需要机器人有该群消息的读权限；失败时日志有 `quoted message fetch failed` |

## 排错

| 现象 | 检查 |
|---|---|
| 文件只看到 `<file key=…/>` 占位 | 插件进程是否是含本功能的 build（日志应有 `[附件]` 或 `inbound file failed`）；`attachments.saveFile` 是否可用（日志会提示 `no saveFile`） |
| 引用没有原文 | 日志 `quoted message fetch failed` → 权限或消息不存在；被引用消息可能是较老的历史消息 |
| 文件下载 400 | 与图片同理：必须用 `messageResource.get`，不能用 `im.v1.file.get`（那个只服务本应用上传的文件） |
