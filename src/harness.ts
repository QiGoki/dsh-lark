import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { conversationKey, summarizeTurn, toSessionId } from './conversation.ts'
import type { ConversationMessage } from './conversation.ts'
import type { DomainName } from './config.ts'
import { attachQuestionBridge } from './questions.ts'
import type { QuestionTarget } from './questions.ts'

interface AgentLike {
  session: { id: unknown; seq: number } & (
    | { snapshotEvents(fromSeq?: number): readonly any[] }
    | { events: readonly any[] }
  )
  whenIdle(): Promise<void>
  followup(message: ReturnType<typeof createUserMessage>): void
  /** Agent-scoped context; the attachment store is mounted there. */
  readonly ctx?: { get(name: string): unknown }
}

interface AgentHandleLike { agent: AgentLike; dispose(): Promise<void> }

// fnosImages: media types the Harness attachment store accepts, decided from
// magic bytes because the store rejects a declared type that disagrees with
// the decoded bytes (IMAGE_TYPE_MISMATCH).
type SaveableImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

function sniffImageMediaType(bytes: Uint8Array): SaveableImageMediaType | undefined {
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  return undefined
}

/** Structural view of a stored non-image attachment. */
export interface FileAttachmentRefLike {
  attachmentId: string
  name: string
  bytes: number
}

/** Structural view of the Harness attachment service (`ctx.get('attachments')`). */
export interface AttachmentStoreLike {
  saveImages(inputs: readonly {
    data: Uint8Array
    mediaType: SaveableImageMediaType
    name?: string
  }[]): Promise<readonly unknown[]>
  /** Store a non-image attachment in the same content-addressed store. */
  saveFile?(input: { data: Uint8Array; name?: string }): Promise<FileAttachmentRefLike>
  /** Local path of a stored attachment, so the agent can open it with its tools. */
  fileHostPath?(ref: FileAttachmentRefLike): string | undefined
}

/** Structural view of the Lark channel slice used for inbound media downloads. */
export interface InboundResourceChannel {
  downloadResource(fileKey: string, type: 'image' | 'file'): Promise<Buffer>
  /** Raw generated client, needed for the message-resource endpoint. */
  rawClient?: unknown
}

/**
 * Read whatever a Lark download endpoint returned into a Buffer: the generated
 * stream endpoints answer with a { getReadableStream } wrapper, older ones with
 * a Buffer or a { data } envelope.
 */
async function streamResultToBuffer(result: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(result)) return result
  if (result instanceof Uint8Array) return Buffer.from(result)
  if (result !== null && typeof result === 'object') {
    const wrapper = result as { getReadableStream?: () => AsyncIterable<unknown>; data?: unknown }
    if (typeof wrapper.getReadableStream === 'function') {
      const chunks: Buffer[] = []
      for await (const chunk of wrapper.getReadableStream()) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
      }
      return Buffer.concat(chunks)
    }
    if (Buffer.isBuffer(wrapper.data)) return wrapper.data
    if (wrapper.data instanceof Uint8Array) return Buffer.from(wrapper.data)
  }
  throw new Error('unexpected image download response')
}

/**
 * Download one image attached to an inbound message. Feishu only serves message
 * images through the message-resource endpoint (im.v1.image.get serves only
 * images this app uploaded, and answers 400/234001 otherwise), so prefer it and
 * keep the plain endpoint as a fallback.
 */
async function downloadInboundImage(
  channel: InboundResourceChannel,
  messageId: string | undefined,
  fileKey: string,
  type: 'image' | 'file' = 'image',
): Promise<Buffer> {
  const raw = channel.rawClient as { im?: { v1?: { messageResource?: { get?: unknown } } } } | undefined
  const messageResource = raw?.im?.v1?.messageResource
  if (messageId !== undefined && messageResource !== undefined && typeof messageResource.get === 'function') {
    const result = await (messageResource.get as (payload: unknown) => Promise<unknown>)({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    })
    return await streamResultToBuffer(result)
  }
  return await channel.downloadResource(fileKey, type)
}

/** Structural view of the channel slice used to place and rewrite question cards. */
export interface QuestionCardChannel {
  send(chatId: string, input: { card: object }, opts?: { replyInThread?: boolean }): Promise<{ messageId?: string }>
  updateCard(messageId: string, card: object): Promise<unknown>
}

/** One media descriptor the Lark channel attached to an inbound message. */
export interface InboundResource {
  type: string
  fileKey: string
  fileName?: string
}

function eventsFrom(session: AgentLike['session'], firstSeq: number): readonly any[] {
  return 'snapshotEvents' in session
    ? session.snapshotEvents(firstSeq)
    : session.events
}

interface WorkspaceLike {
  path: string
  attachSession(sessionId: unknown): Promise<void>
}

export interface HarnessDependencies {
  agents: {
    create: (options: any) => Promise<AgentHandleLike>
    resume: (options: any) => Promise<AgentHandleLike>
    get: (id: ReturnType<typeof toSessionId>) => AgentLike | undefined
  }
  sessions: { flush(session: AgentLike['session']): Promise<unknown> }
  sessionPersistence: { list(): Promise<Array<{ id: string }>> }
  selection(): { provider: string; model: string }
  agentPresets: {
    resolve(id?: string): Promise<{ id: string }>
    mount(agentCtx: Parameters<typeof installModelSelection>[0], id?: string): Promise<unknown>
  }
  workspaceRegistry: {
    list(): WorkspaceLike[]
    resolveByPath(path: string): Promise<WorkspaceLike | undefined>
  }
  /** Optional attachment store or lazy lookup; absent keeps replies text-only. */
  attachments?: AttachmentStoreLike | (() => AttachmentStoreLike | undefined)
  /**
   * Plugin root context. Used as the ask_user waterfall target when the agent
   * object exposes no context of its own.
   */
  rootCtx?: unknown
}

export interface HarnessBridgeConfig {
  domain: DomainName
  workspace?: string
  agentPreset?: string
  provider?: string
  model?: string
}

export interface InboundMessage extends ConversationMessage {
  content: string
  messageId?: string
  /** Media descriptors the Lark channel extracted from the message. */
  resources?: readonly InboundResource[]
}

/**
 * Resolve the attachment store from the agent's own context first: a
 * profile-root lookup can be absent because the store may be mounted per agent.
 */
function resolveAttachments(
  deps: HarnessDependencies,
  agent: AgentLike,
): AttachmentStoreLike | undefined {
  const scoped = agent.ctx?.get('attachments') as AttachmentStoreLike | undefined
  if (scoped !== undefined) return scoped
  const root = deps.attachments
  return typeof root === 'function' ? root() : root
}

/** Structural view of the quoted-message lookup the plugin performs. */
interface QuotedContent {
  text: string
  resources: InboundResource[]
}

function parseLarkContent(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') return parsed as Record<string, unknown>
  } catch { /* not JSON (older plain messages) */ }
  return { text: raw }
}

/** Flatten a Feishu post body (nested tag arrays) into plain text. */
function postTextOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(item => postTextOf(item)).filter(Boolean).join('')
  if (node === null || typeof node !== 'object') return ''
  const record = node as Record<string, unknown>
  if (typeof record.text === 'string') return record.text
  return postTextOf(record.content)
}

function textOfLarkContent(msgType: string | undefined, parsed: Record<string, unknown>): string {
  if (msgType === 'text') return typeof parsed.text === 'string' ? parsed.text : ''
  if (msgType === 'post') {
    const post = parsed as { title?: unknown; content?: unknown }
    const title = typeof post.title === 'string' ? post.title : ''
    return [title, postTextOf(post.content)].filter(part => part !== '').join('\n')
  }
  return ''
}

/**
 * Fetch the message a user quoted/replied to: the event only carries `parent_id`,
 * so the original body is read back through `im.v1.message.get`. Returns its text
 * plus any image/file resources so they can be materialised like the current one.
 */
async function fetchQuotedContext(
  channel: InboundResourceChannel,
  messageId: string,
): Promise<QuotedContent | undefined> {
  try {
    const raw = channel.rawClient as { im?: { v1?: { message?: { get?: unknown } } } } | undefined
    const getMessage = raw?.im?.v1?.message?.get
    if (typeof getMessage !== 'function') return undefined
    const response = await (getMessage as (payload: unknown) => Promise<unknown>)({ path: { message_id: messageId } })
    const data = (response as { data?: unknown } | undefined)?.data
    const first = Array.isArray((data as { items?: unknown[] } | undefined)?.items)
      ? ((data as { items: unknown[] }).items[0])
      : data
    const item = first as { msg_type?: string; body?: { content?: string } } | undefined
    if (item === undefined || item === null) return undefined
    const parsed = parseLarkContent(item.body?.content ?? '')
    const resources: InboundResource[] = []
    if (item.msg_type === 'image' && typeof parsed.image_key === 'string') {
      resources.push({ type: 'image', fileKey: parsed.image_key })
    }
    if (item.msg_type === 'file' && typeof parsed.file_key === 'string') {
      resources.push({
        type: 'file',
        fileKey: parsed.file_key,
        ...(typeof parsed.file_name === 'string' ? { fileName: parsed.file_name } : {}),
      })
    }
    return { text: textOfLarkContent(item.msg_type, parsed), resources }
  } catch (error: unknown) {
    console.warn(`dsh-lark: quoted message fetch failed (${messageId}): ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** The ctx slice the question bridge needs. */
function questionTargetOf(candidate: unknown): QuestionTarget | undefined {
  const ctx = candidate as { on?: unknown } | undefined
  if (ctx === undefined || typeof ctx.on !== 'function') return undefined
  return ctx as QuestionTarget
}

export class HarnessConversationService {
  private readonly handles = new Map<string, Promise<AgentHandleLike>>()
  /**
   * Per-conversation serialization: the channel-level chat queue stays off so
   * card callbacks are never queued behind the turn waiting for its answer.
   */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Last chat each conversation spoke in, needed to place question cards. */
  private readonly chats = new Map<string, { chatId: string; replyInThread: boolean }>()
  private readonly questionBridges = new WeakMap<AgentLike, () => void>()
  private readonly questionDisposers = new Set<() => void>()
  /** Set once the Lark channel exists; without it replies stay text-only. */
  private channel?: InboundResourceChannel & Partial<QuestionCardChannel>

  constructor(private readonly deps: HarnessDependencies, private readonly config: HarnessBridgeConfig) {}

  attachChannel(channel: InboundResourceChannel & Partial<QuestionCardChannel>): void {
    this.channel = channel
  }

  /**
   * Materialise one message's media into prompt parts: images become image blocks
   * (via the Harness attachment store, same place as web-dropped images), files
   * are stored through the same store and announced by their local path so the
   * agent can open them with its file/office tools.
   */
  private async materializeResources(
    attachments: AttachmentStoreLike,
    channel: InboundResourceChannel,
    messageId: string | undefined,
    resources: readonly InboundResource[] | undefined,
  ): Promise<{ parts: unknown[]; notes: string[]; consumed: string[] }> {
    const parts: unknown[] = []
    const notes: string[] = []
    const consumed: string[] = []
    for (const resource of resources ?? []) {
      if (typeof resource.fileKey !== 'string') continue
      try {
        if (resource.type === 'image') {
          const bytes = await downloadInboundImage(channel, messageId, resource.fileKey)
          const mediaType = sniffImageMediaType(bytes)
          if (mediaType === undefined) {
            console.warn(`dsh-lark: unsupported inbound image bytes (${resource.fileKey}); keeping placeholder text`)
            continue
          }
          const refs = await attachments.saveImages([{
            data: bytes,
            mediaType,
            ...(resource.fileName !== undefined && resource.fileName !== '' ? { name: resource.fileName } : {}),
          }])
          for (const ref of refs) parts.push({ type: 'image', attachment: ref })
          consumed.push(resource.fileKey)
        } else if (resource.type === 'file') {
          if (attachments.saveFile === undefined) {
            console.warn('dsh-lark: attachment store has no saveFile; inbound file left as placeholder')
            continue
          }
          const bytes = await downloadInboundImage(channel, messageId, resource.fileKey, 'file')
          const ref = await attachments.saveFile({
            data: bytes,
            ...(resource.fileName !== undefined && resource.fileName !== '' ? { name: resource.fileName } : {}),
          })
          const hostPath = attachments.fileHostPath?.(ref)
          notes.push(`[附件] ${ref.name}（${ref.bytes} 字节）${hostPath !== undefined ? `已保存到 ${hostPath}` : `已入库（attachmentId=${ref.attachmentId}）`}，可用文件/office 工具读取`)
          consumed.push(resource.fileKey)
        }
      } catch (error: unknown) {
        console.warn(`dsh-lark: inbound ${resource.type} failed (${resource.fileKey}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { parts, notes, consumed }
  }

  /**
   * Build prompt content for one inbound message: its text, the quoted message it
   * replies to (the event only carries parent_id), plus image blocks and stored
   * file attachments. Any failure downgrades to the channel's text placeholder.
   */
  private async buildPromptContent(message: InboundMessage, agent: AgentLike): Promise<unknown[]> {
    const fallback = [{ type: 'text', text: message.content }]
    const attachments = resolveAttachments(this.deps, agent)
    const channel = this.channel
    if (attachments === undefined || channel === undefined) return fallback

    let text = message.content
    const parts: unknown[] = []
    const notes: string[] = []

    const own = await this.materializeResources(attachments, channel, message.messageId, message.resources)
    parts.push(...own.parts)
    notes.push(...own.notes)
    for (const key of own.consumed) text = text.split(`![image](${key})`).join('')

    if (message.replyToMessageId !== undefined) {
      const quoted = await fetchQuotedContext(channel, message.replyToMessageId)
      if (quoted !== undefined) {
        if (quoted.text !== '') text = `[引用消息] ${quoted.text}\n${text}`
        const fromQuoted = await this.materializeResources(attachments, channel, message.replyToMessageId, quoted.resources)
        parts.push(...fromQuoted.parts)
        notes.push(...fromQuoted.notes)
      }
    }

    // Drop the SDK's placeholders for media that was materialised or replaced by a note.
    text = text.replace(/<file key="[^"]*"(?: name="[^"]*")?\/>/gu, '').trim()
    if (notes.length > 0) text = [text, ...notes].filter(line => line !== '').join('\n')
    const cleaned = text.replace(/[ \t]+\n/gu, '\n').trim()

    if (parts.length === 0) return cleaned === '' ? fallback : [{ type: 'text', text: cleaned }]
    return cleaned === '' ? parts : [{ type: 'text', text: cleaned }, ...parts]
  }

  async reply(message: InboundMessage): Promise<string> {
    const key = conversationKey(message)
    this.chats.set(key, { chatId: message.chatId, replyInThread: message.threadId !== undefined })
    const previous = this.chains.get(key) ?? Promise.resolve()
    const current = previous.then(() => this.replyOnce(key, message), () => this.replyOnce(key, message))
    this.chains.set(key, current.then(() => undefined, () => undefined))
    return await current
  }

  private async replyOnce(key: string, message: InboundMessage): Promise<string> {
    const handle = await this.getOrCreate(key)
    const agent = handle.agent
    await agent.whenIdle()
    const firstSeq = agent.session.seq
    agent.followup(createUserMessage({
      // Content blocks are built structurally (text + image refs); the block union
      // lives in dsh-llm, so cast at this single boundary.
      content: (await this.buildPromptContent(message, agent)) as Parameters<typeof createUserMessage>[0]['content'],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    await this.deps.sessions.flush(agent.session)
    const result = summarizeTurn(eventsFrom(agent.session, firstSeq), firstSeq)
    if (!result.ok) throw new Error('Harness turn did not produce a successful assistant response')
    return result.text
  }

  /**
   * Route this agent's ask_user_question calls to Feishu cards. One bridge per
   * agent object (each resume hands out a new one).
   */
  private attachQuestions(agent: AgentLike, key: string): void {
    const channel = this.channel
    if (channel === undefined || agent === undefined) return
    if (channel.send === undefined || channel.updateCard === undefined) return
    if (this.questionBridges.has(agent)) return
    const target = questionTargetOf(agent.ctx) ?? questionTargetOf(this.deps.rootCtx)
    if (target === undefined) {
      console.warn('dsh-lark: no context available for ask_user bridging')
      return
    }
    const cardChannel = channel as QuestionCardChannel
    const dispose = attachQuestionBridge(target, {
      agent,
      sendCard: async (card) => {
        const chat = this.chats.get(key)
        if (chat === undefined) throw new Error('no chat recorded for this conversation yet')
        const sent = await cardChannel.send(chat.chatId, { card }, chat.replyInThread ? { replyInThread: true } : {})
        return sent?.messageId
      },
      updateCard: (messageId, card) => cardChannel.updateCard(messageId, card),
    })
    this.questionBridges.set(agent, dispose)
    this.questionDisposers.add(dispose)
  }

  async dispose(): Promise<void> {
    for (const disposeQuestions of this.questionDisposers) {
      try {
        disposeQuestions()
      } catch { /* ignore */ }
    }
    this.questionDisposers.clear()
    const handles = await Promise.allSettled(this.handles.values())
    await Promise.all(handles.flatMap(result => result.status === 'fulfilled' ? [result.value.dispose()] : []))
    this.handles.clear()
  }

  private getOrCreate(key: string): Promise<AgentHandleLike> {
    let pending = this.handles.get(key)
    if (pending !== undefined) return pending
    pending = this.createAgent(key).catch((error: unknown) => {
      this.handles.delete(key)
      throw error
    })
    this.handles.set(key, pending)
    return pending
  }

  private async createAgent(key: string): Promise<AgentHandleLike> {
    const sessionId = toSessionId(this.config.domain, key)
    const liveAgent = this.deps.agents.get(sessionId)
    if (liveAgent !== undefined) {
      this.attachQuestions(liveAgent, key)
      return { agent: liveAgent, dispose: async () => undefined }
    }
    const fallback = this.deps.selection()
    const selection = {
      provider: this.config.provider ?? fallback.provider,
      model: this.config.model ?? fallback.model,
    }
    const workspace = this.config.workspace === undefined
      ? this.deps.workspaceRegistry.list()[0]
      : await this.deps.workspaceRegistry.resolveByPath(this.config.workspace)
    const cwd = this.config.workspace ?? workspace?.path ?? process.cwd()
    const agentPreset = (await this.deps.agentPresets.resolve(this.config.agentPreset)).id
    const setup = async (agentCtx: Parameters<typeof installModelSelection>[0]) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined })
      await this.deps.agentPresets.mount(agentCtx, agentPreset)
    }
    const persisted = (await this.deps.sessionPersistence.list()).some(item => item.id === sessionId)
    const resume = () => this.deps.agents.resume({ resumeSessionId: sessionId, agentOptions: selection, setup })
    let handle
    if (persisted) {
      handle = await resume()
    } else {
      try {
        handle = await this.deps.agents.create({
          sessionId,
          meta: { cwd, agentPreset },
          agentOptions: selection,
          setup,
        })
      } catch (createError: unknown) {
        // fnosConflictResume: the session can exist on disk without being surfaced by
        // sessionPersistence.list(); resume it instead of failing the whole message.
        const message = createError instanceof Error ? createError.message : String(createError)
        if (!message.includes('already exists')) throw createError
        console.warn(`dsh-lark: ${sessionId} exists on disk but was not listed; resuming`)
        handle = await resume()
      }
    }
    try {
      await workspace?.attachSession(sessionId)
    } catch (error: unknown) {
      await handle.dispose()
      throw error
    }
    this.attachQuestions(handle.agent, key)
    return handle
  }
}
