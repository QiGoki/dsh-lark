import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { conversationKey, summarizeTurn, toSessionId } from './conversation.ts'
import type { ConversationMessage } from './conversation.ts'
import type { DomainName } from './config.ts'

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

/** Structural view of the Harness attachment service (`ctx.get('attachments')`). */
export interface AttachmentStoreLike {
  saveImages(inputs: readonly {
    data: Uint8Array
    mediaType: SaveableImageMediaType
    name?: string
  }[]): Promise<readonly unknown[]>
}

/** Structural view of the Lark channel slice used for inbound media downloads. */
export interface InboundResourceChannel {
  downloadResource(fileKey: string, type: 'image' | 'file'): Promise<Buffer>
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

export class HarnessConversationService {
  private readonly handles = new Map<string, Promise<AgentHandleLike>>()
  /** Set once the Lark channel exists; without it replies stay text-only. */
  private channel?: InboundResourceChannel

  constructor(private readonly deps: HarnessDependencies, private readonly config: HarnessBridgeConfig) {}

  attachChannel(channel: InboundResourceChannel): void {
    this.channel = channel
  }

  /**
   * Build prompt content for one inbound message: its text plus one image block
   * per Feishu image resource, stored through the Harness attachment service so
   * the bytes land in the same `$DSH_HOME/attachments` store as web-dropped
   * images. Any failure downgrades to the text placeholder the channel made.
   */
  private async buildPromptContent(message: InboundMessage, agent: AgentLike): Promise<readonly unknown[]> {
    const fallback = [{ type: 'text', text: message.content }]
    const attachments = resolveAttachments(this.deps, agent)
    const channel = this.channel
    if (attachments === undefined || channel === undefined || message.resources === undefined) return fallback
    const imageResources = message.resources.filter(resource => resource.type === 'image' && typeof resource.fileKey === 'string')
    if (imageResources.length === 0) return fallback
    let text = message.content
    const parts: unknown[] = []
    for (const resource of imageResources) {
      try {
        const bytes = await channel.downloadResource(resource.fileKey, 'image')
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
        text = text.split(`![image](${resource.fileKey})`).join('')
      } catch (error: unknown) {
        console.warn(`dsh-lark: inbound image failed (${resource.fileKey}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (parts.length === 0) return fallback
    const cleaned = text.replace(/[ \t]+\n/gu, '\n').trim()
    return cleaned === '' ? parts : [{ type: 'text', text: cleaned }, ...parts]
  }

  async reply(message: InboundMessage): Promise<string> {
    const key = conversationKey(message)
    const handle = await this.getOrCreate(key)
    const agent = handle.agent
    await agent.whenIdle()
    const firstSeq = agent.session.seq
    agent.followup(createUserMessage({
      content: await this.buildPromptContent(message, agent),
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    await this.deps.sessions.flush(agent.session)
    const result = summarizeTurn(eventsFrom(agent.session, firstSeq), firstSeq)
    if (!result.ok) throw new Error('Harness turn did not produce a successful assistant response')
    return result.text
  }

  async dispose(): Promise<void> {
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
    return handle
  }
}
