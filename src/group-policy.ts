import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Per-group "only answer when mentioned" policy, kept as a data file instead of
 * plugin configuration:
 *
 *   $DSH_HOME/lark-patch/mention-only-groups.json   ->  ["oc_xxx", "oc_yyy"]
 *
 * The file's mtime is checked on every inbound message, so adding or removing a
 * chat id takes effect on the next message — no restart and no plugin reload.
 * A missing or unreadable file means "no group requires a mention".
 */
export function mentionOnlyGroupsPath(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'lark-patch', 'mention-only-groups.json')
}

let cachedPath = ''
let cachedMtime = -1
let cachedIds: ReadonlySet<string> = new Set()

function readIds(path: string): ReadonlySet<string> {
  try {
    const stat = statSync(path)
    if (path === cachedPath && stat.mtimeMs === cachedMtime) return cachedIds
    // A BOM (e.g. written by PowerShell) would break JSON.parse; tolerate it.
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    const ids = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
    cachedPath = path
    cachedMtime = stat.mtimeMs
    cachedIds = new Set(ids)
    return cachedIds
  } catch {
    cachedPath = path
    cachedMtime = -1
    cachedIds = new Set()
    return cachedIds
  }
}

/** Whether this chat only gets replies when the bot is mentioned. */
export function isMentionOnlyGroup(chatId: string): boolean {
  return readIds(mentionOnlyGroupsPath()).has(chatId)
}

/** Every chat id currently configured as mention-only (diagnostics). */
export function mentionOnlyGroups(): readonly string[] {
  return [...readIds(mentionOnlyGroupsPath())]
}
