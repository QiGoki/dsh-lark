import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Domain, LoggerLevel, createLarkChannel } from '@larksuiteoapi/node-sdk'
import type { LarkChannel, LarkChannelOptions, NormalizedMessage } from '@larksuiteoapi/node-sdk'
import type { RuntimeConfig } from './config.ts'
import type { HarnessConversationService } from './harness.ts'
import { handleCardAction } from './questions.ts'
import { isMentionOnlyGroup } from './group-policy.ts'

export type ChannelFactory = (options: LarkChannelOptions) => LarkChannel
export interface PluginLogger {
  info(message: string): unknown
  warn(message: string): unknown
  error(message: string): unknown
}

// fnosImages: Feishu rejects message images above 10 MB, so oversized local
// files stay as text instead of a failed upload.
const OUTBOUND_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const OUTBOUND_IMAGE_PATTERN = /!\[[^\]\n]*\]\(\s*<?([^)\n>]+)>?\s*\)/gu
const OUTBOUND_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.tif', '.tiff'])

/**
 * Split a Harness reply into local absolute image paths and the remaining text.
 * A path is only lifted when it exists, is a regular file, and carries an image
 * extension, so ordinary links and remote URLs stay plain markdown.
 */
export function extractLocalImageRefs(text: string): { text: string; images: string[] } {
  if (typeof text !== 'string' || text === '') return { text: '', images: [] }
  const images: string[] = []
  const kept: string[] = []
  let cursor = 0
  for (const match of text.matchAll(OUTBOUND_IMAGE_PATTERN)) {
    const candidate = normalizeLocalImagePath(match[1] ?? '')
    if (candidate === undefined) continue
    images.push(candidate)
    kept.push(text.slice(cursor, match.index))
    cursor = match.index + match[0].length
  }
  if (images.length === 0) return { text, images }
  kept.push(text.slice(cursor))
  return { text: kept.join('').replace(/\n{3,}/gu, '\n\n').trim(), images }
}

function normalizeLocalImagePath(raw: string): string | undefined {
  let candidate = raw.trim()
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return undefined
    }
  }
  if (!isAbsolute(candidate)) return undefined
  if (!OUTBOUND_IMAGE_EXTENSIONS.has(extname(candidate).toLowerCase())) return undefined
  try {
    if (!statSync(candidate).isFile()) return undefined
  } catch {
    return undefined
  }
  return candidate
}

/**
 * Remember the chat of the latest inbound message: post-restart notifications
 * (and any future proactive send) need a chat id before a message arrives.
 */
export function rememberChat(chatId: string): void {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const dir = join(home, 'lark-patch')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'last-chat.json'), JSON.stringify({ chatId, updatedAt: Date.now() }))
  } catch (error: unknown) {
    console.warn(`dsh-lark: could not remember chat: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * fnosMentionOnly: record the routing facts of the latest inbound message. The
 * @-only override is per chat, so whether a chat is a group and whether the bot
 * was mentioned must stay auditable from outside the process.
 */
export function rememberInbound(
  message: Pick<NormalizedMessage, 'chatId' | 'chatType' | 'mentionedBot'>,
  ignored: boolean,
): void {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const dir = join(home, 'lark-patch')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'last-inbound.json'), JSON.stringify({
      chatId: message.chatId,
      chatType: message.chatType,
      mentionedBot: message.mentionedBot,
      ignored,
      at: Date.now(),
    }))
  } catch (error: unknown) {
    console.warn(`dsh-lark: could not remember inbound message: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function startChannel(
  config: Omit<RuntimeConfig, 'appSecretRef'>,
  bridge: Pick<HarnessConversationService, 'reply' | 'dispose' | 'attachChannel'>,
  factory: ChannelFactory = createLarkChannel,
  logger: PluginLogger = console,
  terminalLogger?: Pick<PluginLogger, 'error'>,
): Promise<() => Promise<void>> {
  const logError = (message: string) => {
    logger.error(message)
    terminalLogger?.error(message)
  }
  const channel = factory({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    domain: config.domain === 'lark' ? Domain.Lark : Domain.Feishu,
    source: 'dsh-lark',
    loggerLevel: LoggerLevel.info,
    handshakeTimeoutMs: 15_000,
    policy: {
      requireMention: config.requireMention,
      dmMode: config.dmMode,
      groupAllowlist: config.groupAllowlist,
      dmAllowlist: config.dmAllowlist,
      respondToMentionAll: false,
    },
    safety: {
      // Card callbacks share the per-chat queue; with it enabled a card click
      // would queue behind the very turn waiting for that answer (deadlock).
      // Serialization now lives in HarnessConversationService per conversation.
      chatQueue: { enabled: false },
      staleMessageWindowMs: 5 * 60_000,
      // The SDK's default 12 h action dedup would swallow a second click on the
      // same button; 60 s is enough to absorb the 3 s ack retries.
      dedup: { ttl: 60_000, maxEntries: 10_000 },
    },
  })

  bridge.attachChannel(channel)

  // fnosMentionOnly: per-chat @-only override. Two sources, both optional:
  //   - config.mentionOnlyChats (static, needs a reload when edited)
  //   - $DSH_HOME/lark-patch/mention-only-groups.json (data file, read per message
  //     with an mtime cache, so adding a chat needs NO restart and NO reload)
  // The channel policy itself stays open for every other chat, so only these
  // groups are quiet unless the bot is mentioned; DMs are always unaffected.
  const mentionOnlyChats = new Set(config.mentionOnlyChats)

  const unsubscribers = [
    channel.on('cardAction', (event) => handleCardAction(event)),
    channel.on('message', async (message: NormalizedMessage) => {
      const mentionOnly = message.chatType === 'group' &&
        (mentionOnlyChats.has(message.chatId) || isMentionOnlyGroup(message.chatId))
      const ignored = mentionOnly && !message.mentionedBot
      rememberInbound(message, ignored)
      if (ignored) {
        logger.info(`dsh-lark: mention-only chat ${message.chatId}: ignored a message without an @ to the bot`)
        return
      }
      const replyInThread = message.threadId !== undefined
      rememberChat(message.chatId)
      // fnosTypingReaction: acknowledge with a Typing emoji before the turn runs.
      let typingReactionId: string | undefined
      try {
        typingReactionId = await channel.addReaction(message.messageId, 'Typing')
      } catch (reactionError: unknown) {
        logger.warn(`dsh-lark: typing reaction failed: ${reactionError instanceof Error ? reactionError.message : String(reactionError)}`)
      }
      try {
        const reply = await bridge.reply(message)
        // fnosImages: local images referenced by the reply are uploaded and sent
        // as Feishu image messages, because post/markdown never renders files.
        const outbound = extractLocalImageRefs(reply)
        for (const imagePath of outbound.images) {
          try {
            const source = readFileSync(imagePath)
            if (source.byteLength > OUTBOUND_IMAGE_MAX_BYTES) {
              logger.warn(`dsh-lark: outbound image exceeds ${OUTBOUND_IMAGE_MAX_BYTES} bytes, left as text: ${imagePath}`)
              outbound.text = [outbound.text, `![image](${imagePath})`].filter(part => part !== '').join('\n\n')
              continue
            }
            await channel.send(message.chatId, { image: { source } }, {
              replyTo: message.messageId,
              replyInThread,
            })
          } catch (imageError: unknown) {
            logger.warn(`dsh-lark: outbound image failed (${imagePath}): ${imageError instanceof Error ? imageError.message : String(imageError)}`)
          }
        }
        if (outbound.text.trim() !== '') {
          await channel.send(message.chatId, { markdown: outbound.text }, {
            replyTo: message.messageId,
            replyInThread,
          })
        }
      } catch (error: unknown) {
        logError(`dsh-lark: message handling failed: ${error instanceof Error ? error.message : String(error)}`)
        await channel.send(message.chatId, { text: config.errorMessage }, {
          replyTo: message.messageId,
          replyInThread,
        }).catch((sendError: unknown) => {
          logError(`dsh-lark: fallback reply failed: ${sendError instanceof Error ? sendError.message : String(sendError)}`)
        })
      } finally {
        if (typingReactionId !== undefined) {
          await channel.removeReaction(message.messageId, typingReactionId).catch((reactionError: unknown) => {
            logger.warn(`dsh-lark: typing reaction cleanup failed: ${reactionError instanceof Error ? reactionError.message : String(reactionError)}`)
          })
        }
      }
    }),
    channel.on('reconnecting', () => { logger.warn('dsh-lark: WebSocket reconnecting') }),
    channel.on('reconnected', () => { logger.info('dsh-lark: WebSocket reconnected') }),
    channel.on('error', (error) => { logError(`dsh-lark: channel error: ${String(error)}`) }),
  ]
  try {
    await channel.connect()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const redacted = config.appSecret === '' ? detail : detail.split(config.appSecret).join('[redacted]')
    logError(`dsh-lark: WebSocket connection failed: ${redacted}`)
    for (const unsubscribe of unsubscribers) unsubscribe()
    await bridge.dispose()
    throw error
  }
  logger.info('dsh-lark: WebSocket connected')

  return async () => {
    for (const unsubscribe of unsubscribers) unsubscribe()
    try {
      await channel.disconnect()
      logger.info('dsh-lark: WebSocket disconnected')
    } finally {
      await bridge.dispose()
    }
  }
}
