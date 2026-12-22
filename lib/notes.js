/** 笔记与划线：一本书里的引文 + 读者/AI 的想法。 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

// 只折叠位置、原文和内容均相同的记录。本机副本始终保留，云端撤销后会再次独立显示。
function mergeReadingNotes(items) {
  const identity = (item) => {
    if (item.origin === 'fanqie' && item.mode === 'thought' && item.chapterUid != null) {
      return JSON.stringify([item.bookId, String(item.chapterUid), 'thought', item.note])
    }
    return item.chapterUid != null && item.range && ['highlight', 'thought'].includes(item.mode)
      ? JSON.stringify([item.bookId, String(item.chapterUid), item.range, item.mode, item.quote, item.note])
      : null
  }
  const local = new Map()
  const matched = new Set()
  for (const item of items) {
    const key = identity(item)
    if (key && !item.origin) local.set(key, item)
    else if (item.origin === 'fanqie' && item.remoteCommentId) {
      const linked = items.find(row => !row.origin && row.owner === item.owner && row.bookId === item.bookId && row.remoteCommentId === item.remoteCommentId)
      if (linked) { item.localCopy = linked.id; item.replies = linked.replies || []; item.visibility = linked.visibility }
    }
  }
  return items
    .map((item) => {
      if (!item.origin) return item
      if (item.localCopy) {
        const copy = items.find(row => row.id === item.localCopy)
        if (copy && !matched.has(copy.id)) {
          matched.add(copy.id)
          return { ...item, localCopy: copy.id }
        }
      }
      const copy = local.get(identity(item))
      if (!copy || matched.has(copy.id)) return item
      matched.add(copy.id)
      return { ...item, localCopy: copy.id }
    })
    .filter((item) => !matched.has(item.id))
}

export class Notes {
  constructor(root) {
    this.file = path.join(root, 'notes.json')
    this.notes = []
    this.loaded = false
    this.queue = Promise.resolve()
  }

  async load() {
    if (this.loaded) return this.notes
    this.loading ??= this.#read().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  async #read() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('笔记文件格式异常，已停止写入。')
      this.notes = parsed.filter((note) => note && typeof note.id === 'string')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.notes = []
    }
    this.loaded = true
    return this.notes
  }

  serialize(operation) {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #persist() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(this.notes, null, 2), { mode: 0o600 })
    await fsp.rename(tmp, this.file)
  }

  async list({ bookId, copies = false, includeDeleted = false, visible = () => true } = {}) {
    await this.load()
    const items = (bookId ? this.notes.filter((note) => note.bookId === bookId) : this.notes)
      .filter((note) => visible(note) && (includeDeleted || !note.deletedAt))
      .map(note => ({ ...note }))
    return (copies ? [...items] : mergeReadingNotes(items)).sort((left, right) => right.createdAt - left.createdAt)
  }

  async counts() {
    await this.load()
    const map = new Map()
    for (const note of mergeReadingNotes(this.notes)) map.set(note.bookId, (map.get(note.bookId) ?? 0) + 1)
    return map
  }

  async add(input) {
    return this.serialize(async () => {
      await this.load()
      const note = {
        id: `nt_${crypto.randomBytes(5).toString('hex')}`,
        owner: String(input.owner || ''),
        visibility: ['public', 'cloud'].includes(input.visibility) ? input.visibility : 'local',
        bookId: String(input.bookId ?? ''),
        bookTitle: String(input.bookTitle ?? ''),
        chapterIndex: Number(input.chapterIndex) || 0,
        chapterUid: input.chapterUid ?? null,
        font: input.font,
        range: /^\d+-\d+$/.test(input.range) ? String(input.range) : '',
        ...(input.coordBasis === 'weread_raw' ? { coordBasis: 'weread_raw' } : {}),
        ...(Number.isFinite(Number(input.offset)) && Number(input.offset) >= 0 ? { offset: Math.floor(Number(input.offset)) } : {}),
        ...(typeof input.contextBefore === 'string' && input.contextBefore ? { contextBefore: input.contextBefore.slice(-64) } : {}),
        ...(typeof input.contextAfter === 'string' && input.contextAfter ? { contextAfter: input.contextAfter.slice(0, 64) } : {}),
        chapterTitle: String(input.chapterTitle ?? ''),
        quote: String(input.quote ?? '').slice(0, 4000),
        note: String(input.note ?? '').slice(0, 20000),
        mode: ['explain', 'expand', 'note', 'highlight', 'thought', 'bookmark'].includes(input.mode) ? input.mode : 'note',
        ...(Number.isInteger(input.paragraphIndex) && input.paragraphIndex >= 0 ? { paragraphIndex: input.paragraphIndex } : {}),
        color: ['amber','mint','blue','rose'].includes(input.color) ? input.color : 'amber',
        createdAt: Date.now(),
      }
      if (note.range && ['highlight', 'thought'].includes(note.mode)) {
        const match = this.notes.find(
          (item) =>
            !item.origin &&
            item.bookId === note.bookId &&
            (item.owner || '') === note.owner && (item.visibility || 'local') === note.visibility &&
            (note.chapterUid == null ? item.chapterUid == null && note.chapterIndex === item.chapterIndex :
              String(item.chapterUid) === String(note.chapterUid)) &&
            item.range === note.range &&
            item.mode === note.mode &&
            item.quote === note.quote &&
            item.note === note.note,
        )
        if (match) {
          if (note.mode === 'highlight' && input.color && match.color !== note.color) {
            const previous = match.color
            match.color = note.color
            try { await this.#persist() } catch (err) { match.color = previous; throw err }
          }
          return match
        }
      }
      this.notes.push(note)
      try {
        await this.#persist()
      } catch (error) {
        this.notes.pop()
        throw error
      }
      return note
    })
  }

  // 只在完整拉取成功后替换本书的云端快照，不修改本地想法。
  async replaceCloud(bookId, items, highlightsOnly = false, origin = 'weread', scope = null) {
    return this.serialize(async () => {
      await this.load()
      const previous = this.notes
      const incoming = new Set(items.map(item => item.id))
      this.notes = previous
        .filter(note => {
          if (note.bookId !== bookId || note.origin !== origin || (highlightsOnly && note.mode !== 'highlight')) return true
          if (!scope) return false
          const legacyMatch = note.owner == null && scope.userId && String(note.remoteUserId) === String(scope.userId)
          if (note.owner !== scope.owner && !legacyMatch) return true
          return !scope.complete.has(String(note.chapterUid)) && !incoming.has(note.id)
        })
        .concat(items)
      try {
        await this.#persist()
      } catch (error) {
        this.notes = previous
        throw error
      }
    })
  }

  async reply(bookId, id, text, replyTo = 0, visibility = 'local', owner) {
    return this.serialize(async () => {
      await this.load()
      const index = this.notes.findIndex(
        (note) => note.bookId === bookId && note.id === id && note.mode === 'thought' && !note.origin,
      )
      if (index < 0) return null
      const previous = this.notes[index]
      if (owner != null && (previous.owner || '') !== owner) return null
      if (visibility === 'public' && previous.visibility !== 'public') return null
      // 回复按创建顺序追加，楼号从 1 开始，0 代表顶层段评。旧版回复同样可被引用。
      const rows = previous.replies || []
      if (!Number.isSafeInteger(replyTo) || replyTo < 0 || replyTo > rows.length) return null
      const note = { ...previous, replies: [...rows, { text, createdAt: Date.now(), replyTo, visibility }] }
      this.notes[index] = note
      try {
        await this.#persist()
      } catch (error) {
        this.notes[index] = previous
        throw error
      }
      return note
    })
  }

  async attachRemote(bookId, id, patch = {}) {
    return this.serialize(async () => {
      await this.load()
      const note = this.notes.find(item => item.bookId === bookId && item.id === id && !item.origin)
      if (!note) return null
      Object.assign(note, patch)
      await this.#persist()
      return note
    })
  }

  async attachReply(bookId, id, replyIndex, patch = {}) {
    return this.serialize(async () => {
      await this.load()
      const note = this.notes.find(item => item.bookId === bookId && item.id === id && !item.origin)
      if (!note || !Array.isArray(note.replies) || !note.replies[replyIndex]) return null
      Object.assign(note.replies[replyIndex], patch)
      await this.#persist()
      return note
    })
  }

  async remove(id, visible, { allowCloud = false, owner, bookId } = {}) {
    return this.serialize(async () => {
      await this.load()
      const index = this.notes.findIndex(
        (note) => note.id === id && (bookId == null || note.bookId === bookId) && (owner == null || owner === note.owner) && (allowCloud || !note.origin) && (!visible || visible.has(note.bookId)),
      )
      if (index < 0) return false
      this.notes.splice(index, 1)
      await this.#persist()
      return true
    })
  }

  // Import as inert local notes only. Never replay remote ids or publication flags.
  async restoreLocal(items) {
    return this.serialize(async () => {
      await this.load()
      const previous = this.notes
      const known = new Set(previous.map(item => item.id))
      const added = []
      for (const item of items) {
        if (!/^nt_[a-f0-9]+$/.test(item.id) || known.has(item.id)) continue
        known.add(item.id)
        added.push(item)
      }
      if (!added.length) return 0
      this.notes = [...previous,...added]
      try { await this.#persist() } catch (error) { this.notes = previous; throw error }
      return added.length
    })
  }

  async removeBook(bookId, owner) {
    return this.serialize(async () => {
      await this.load()
      const before = this.notes.length
      this.notes = this.notes.filter((note) => note.bookId !== bookId || (owner != null && (note.owner || '') !== owner))
      if (this.notes.length !== before) await this.#persist()
    })
  }
}

/** 笔记导出成 Markdown：按书分组、按时间排序，带出处与模式。 */
export function notesToMarkdown(notes, options = {}) {
  const generatedAt = new Date().toLocaleString('zh-CN', { hour12: false })
  const lines = []
  lines.push('# 灯下 · 读书笔记')
  lines.push('')
  if (options.bookTitle) lines.push(`> 出自《${options.bookTitle}》`)
  lines.push(`> 导出时间：${generatedAt} · 共 ${notes.length} 条`)
  lines.push('')

  const groups = new Map()
  for (const note of notes) {
    const key = note.bookId
    if (!groups.has(key)) groups.set(key, { title: note.bookTitle || '未命名', items: [] })
    groups.get(key).items.push(note)
  }

  for (const [, group] of groups) {
    lines.push(`## 《${group.title}》`)
    lines.push('')
    const ordered = [...group.items].sort((left, right) => {
      if (left.chapterIndex !== right.chapterIndex) return left.chapterIndex - right.chapterIndex
      return left.createdAt - right.createdAt
    })
    for (const note of ordered) {
      const where =
        note.chapterIndex < 0
          ? note.chapterTitle || '全书点评或未定位内容'
          : note.chapterTitle
            ? `第 ${note.chapterIndex + 1} 章 · ${note.chapterTitle}`
            : `第 ${note.chapterIndex + 1} 章`
      lines.push(`### ${where}${note.origin === 'weread' ? ' · 微信读书' : ''}`)
      if (note.quote) {
        for (const line of note.quote.split('\n')) lines.push(`> ${line}`)
        lines.push('')
      }
      if (note.note) {
        const label = note.mode === 'explain' ? '**解释**' : note.mode === 'expand' ? '**补充**' : ''
        lines.push(`${label}${label ? '：' : ''}${note.note}`)
        lines.push('')
      }
      for (const [i, reply] of (note.replies || []).entries()) {
        const target = reply.replyTo ? ` → #${reply.replyTo}` : ''
        lines.push(`- 本机回复 #${i + 1}${target} · ${reply.text}`, '')
      }
      lines.push(`<sub>${new Date(note.createdAt).toLocaleString('zh-CN', { hour12: false })}</sub>`)
      lines.push('')
    }
  }
  return lines.join('\n')
}

/** 书单导出：一眼看清读了什么、读到哪。 */
export function shelfToMarkdown(shelf) {
  const generatedAt = new Date().toLocaleString('zh-CN', { hour12: false })
  const lines = ['# 我的书架 · 灯下', '', `> 导出时间：${generatedAt} · 共 ${shelf.length} 本`, '']
  lines.push('| 书名 | 作者 | 来源 | 进度 | 状态 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const book of shelf) {
    const percent =
      book.chapterCount > 0
        ? Math.round((((book.progress?.chapterIndex ?? 0) + (book.progress?.percent ?? 0)) / book.chapterCount) * 100)
        : 0
    const source = book.source === 'weread' ? '微信读书' : book.source === 'fanqie' ? '番茄小说' : '本地'
    lines.push(
      `| ${book.title || '未命名'} | ${book.author || '—'} | ${source} | ${percent}% | ${book.finished ? '读完' : '在读'} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}
