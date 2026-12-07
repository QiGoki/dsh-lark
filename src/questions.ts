import { randomUUID } from 'node:crypto'

/**
 * ask_user_question → Feishu interactive cards.
 *
 * This deployment runs the ask-user tool in legacy blocking mode, so the
 * `user-questions/request` waterfall is the only answer path; without a
 * { prepend: true } listener the DSH web forwarder claims the request first and
 * the question never reaches Feishu. The live request carries no `wait` field on
 * this build (diagnosed: "question request: agent=true wait=false questions=1"),
 * so nothing here depends on a callId.
 */

export interface QuestionOption {
  label: string
  description?: string
}

export interface QuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

export interface QuestionRequest {
  agent?: unknown
  signal?: AbortSignal
  questions?: readonly QuestionItem[]
  wait?: { callId: string; timed?: boolean }
}

export type SubmitAnswer = { skipped: true } | { selected: string }

interface PendingCard {
  question: QuestionItem
  messageId?: string | undefined
  submit(answer: SubmitAnswer): void
  updateCard(messageId: string, card: object): Promise<unknown> | undefined
}

/** Cards awaiting a Feishu answer, keyed by an unguessable per-question token. */
const pendingQuestionCards = new Map<string, PendingCard>()

export function buildQuestionCard(question: QuestionItem, token: string, index: number, total: number): object {
  const options = Array.isArray(question.options) ? question.options : []
  const elements: object[] = [{ tag: 'markdown', content: `**${String(question.question ?? '')}**` }]
  if (typeof question.detail === 'string' && question.detail !== '') {
    elements.push({ tag: 'markdown', content: question.detail })
  }
  if (options.some(option => typeof option.description === 'string' && option.description !== '')) {
    elements.push({
      tag: 'markdown',
      content: options
        .map(option => `- **${option.label}**${typeof option.description === 'string' && option.description !== '' ? '：' + option.description : ''}`)
        .join('\n'),
    })
  }
  for (const [optionIndex, option] of options.entries()) {
    elements.push({
      tag: 'button',
      type: optionIndex === 0 ? 'primary' : 'default',
      text: { tag: 'plain_text', content: String(option.label ?? optionIndex + 1) },
      behaviors: [{ type: 'callback', value: { token, label: String(option.label ?? '') } }],
    })
  }
  elements.push({
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '跳过' },
    behaviors: [{ type: 'callback', value: { token, skip: true } }],
  })
  const title = typeof question.header === 'string' && question.header !== ''
    ? question.header
    : total > 1
      ? `需要你选择（${index + 1}/${total}）`
      : '需要你选择'
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: title } },
    body: { elements },
  }
}

export function buildAnsweredCard(question: QuestionItem, label?: string): object {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'green', title: { tag: 'plain_text', content: '已作答' } },
    body: {
      elements: [
        { tag: 'markdown', content: `**${String(question.question ?? '')}**` },
        { tag: 'markdown', content: label === undefined ? '⏭ 已跳过' : `✅ 已选择：${label}` },
      ],
    },
  }
}

export interface CardActionEvent {
  messageId: string
  chatId: string
  operator?: { openId?: string }
  action?: { value?: unknown; tag?: string; name?: string; option?: string }
}

/**
 * Card button click. Answers synchronously (the channel has a 3 s ack budget) and
 * rewrites the card afterwards through updateCard.
 */
export function handleCardAction(event: CardActionEvent | undefined): void {
  const value = event?.action?.value
  if (value === null || typeof value !== 'object') return
  const { token, label, skip } = value as { token?: unknown; label?: unknown; skip?: unknown }
  if (typeof token !== 'string') return
  const pending = pendingQuestionCards.get(token)
  if (pending === undefined) return
  pendingQuestionCards.delete(token)
  const skipped = skip === true
  if (!skipped && typeof label !== 'string') return
  const chosen = typeof label === 'string' && label !== '' ? label : undefined
  if (!skipped && chosen === undefined) return
  setImmediate(() => {
    if (pending.messageId === undefined) return
    try {
      void pending.updateCard(pending.messageId, buildAnsweredCard(pending.question, chosen))?.catch?.(() => undefined)
    } catch (error: unknown) {
      console.warn(`dsh-lark: question card update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  pending.submit(skipped ? { skipped: true } : { selected: chosen as string })
}

export interface QuestionTarget {
  on(name: string, listener: (request: QuestionRequest, next: () => Promise<unknown>) => unknown, options?: { prepend?: boolean }): () => void
}

export interface QuestionBridgeOptions {
  agent: unknown
  sendCard(card: object): Promise<string | undefined>
  updateCard(messageId: string, card: object): Promise<unknown> | undefined
}

/**
 * Intercept this agent's ask_user_question calls and answer them from Feishu.
 * Returns a disposer. A send failure falls back to the Web GUI (`next()`).
 */
export function attachQuestionBridge(target: QuestionTarget, options: QuestionBridgeOptions): () => void {
  const dispose = target.on('user-questions/request', (request, next) => {
    console.info(`[dsh-lark] question request: agent=${request.agent !== undefined} wait=${request.wait !== undefined} questions=${Array.isArray(request.questions) ? request.questions.length : -1}`)
    if (request.agent !== undefined && request.agent !== options.agent) return next()
    const questions = Array.isArray(request.questions) ? request.questions : []
    if (questions.length === 0) return next()
    const unanswerable = questions.some(question => question.multiSelect === true || !Array.isArray(question.options) || question.options.length === 0)
    if (unanswerable) return next()

    return (async () => {
      const registered: string[] = []
      const answered = new Map<string, string[]>()
      let resolveAnswers: (value: { answers: { id: string; selected: string[] }[] }) => void = () => undefined
      let rejectAnswers: (error: unknown) => void = () => undefined
      const settled = new Promise<{ answers: { id: string; selected: string[] }[] }>((resolve, reject) => {
        resolveAnswers = resolve
        rejectAnswers = reject
      })
      const cleanup = () => {
        for (const token of registered) pendingQuestionCards.delete(token)
      }
      try {
        for (const [index, question] of questions.entries()) {
          const token = randomUUID()
          const entry: PendingCard = {
            question,
            messageId: undefined,
            submit: (answer) => {
              const selected = 'skipped' in answer ? [] : [answer.selected]
              answered.set(question.id, selected)
              if (answered.size < questions.length) return
              cleanup()
              resolveAnswers({ answers: questions.map(item => ({ id: item.id, selected: answered.get(item.id) ?? [] })) })
            },
            updateCard: options.updateCard,
          }
          pendingQuestionCards.set(token, entry)
          registered.push(token)
          entry.messageId = await options.sendCard(buildQuestionCard(question, token, index, questions.length))
          if (entry.messageId === undefined) throw new Error('channel returned no message id')
        }
      } catch (error: unknown) {
        cleanup()
        console.warn(`dsh-lark: question card could not be sent, falling back to the Web GUI: ${error instanceof Error ? error.message : String(error)}`)
        return next()
      }
      const onAbort = () => {
        cleanup()
        rejectAnswers(Object.assign(new Error('ask_user_question was aborted before the user answered'), { code: 'ASK_ABORTED' }))
      }
      if (request.signal !== undefined) {
        request.signal.addEventListener('abort', onAbort, { once: true })
        void settled.finally(() => request.signal?.removeEventListener('abort', onAbort))
      }
      return settled
    })()
  }, { prepend: true })
  return () => void dispose()
}
