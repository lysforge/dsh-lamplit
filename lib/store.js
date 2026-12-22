/**
 * 灯下 · 本地存储。
 *
 * 目录布局（默认 `~/.dsh/lamplit`，可用 LAMPLIT_HOME 覆盖，测试用）：
 *
 *   state.json            设置 + 书架索引 + 两个来源的凭据
 *   books/<id>.json       一本书的正文（章 → blocks）
 *
 * 所有写入走「临时文件 + rename」，并保持 0600；凭据只存本机。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseCookie, ProviderError } from './http.js'
import { accountId } from './providers/reading-sync.js'
import { capabilitiesFor, progressPrecisionFor } from './providers/capabilities.js'

export const DEFAULT_SETTINGS = {
  theme: 'paper',
  fontFamily: 'serif',
  fontSize: 19,
  lineHeight: 1.9,
  measure: 34,
  mode: 'scroll',
  justify: true,
  chromeAutoHide: true,
  continuous: true,
  aiBudget: 3000,
}

const THEMES = new Set(['paper', 'sepia', 'ink', 'moss'])
const FONTS = new Set(['serif', 'sans'])
const MODES = new Set(['scroll', 'paged'])

export const PROVIDER_IDS = ['weread', 'fanqie']

function clampNumber(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/** 只接受已知键；越界值收敛到范围内，非法值退回默认。 */
export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const next = { ...base }
  if (input === null || typeof input !== 'object') return next
  if (THEMES.has(input.theme)) next.theme = input.theme
  if (FONTS.has(input.fontFamily)) next.fontFamily = input.fontFamily
  if (MODES.has(input.mode)) next.mode = input.mode
  if (Number.isInteger(input.aiBudget)) next.aiBudget = Math.max(1000, Math.min(16000, input.aiBudget))
  if (typeof input.continuous === 'boolean') next.continuous = input.continuous
  if (typeof input.justify === 'boolean') next.justify = input.justify
  if (typeof input.chromeAutoHide === 'boolean') next.chromeAutoHide = input.chromeAutoHide
  next.fontSize = clampNumber(input.fontSize, 15, 32, next.fontSize)
  next.lineHeight = clampNumber(input.lineHeight, 1.4, 2.4, next.lineHeight)
  next.measure = clampNumber(input.measure, 24, 52, next.measure)
  return next
}

function emptyProvider(id) {
  return {
    id,
    cookie: '',
    apiKey: '',
    account: '',
    lastSyncAt: 0,
    error: null,
    refreshToken: false,
    sessionValid: null,
    owner: '',
    userId: '',
    device: null,
  }
}

function emptyState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    providers: { weread: emptyProvider('weread'), fanqie: emptyProvider('fanqie') },
    github: { repos: [], token: '', seeded: false },
    books: [],
    stats: { seconds: 0, opened: 0, days: {} },
  }
}

async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(tmp, data, { mode: 0o600 })
  await fsp.rename(tmp, file)
}

function newBookId() {
  return `bk_${crypto.randomBytes(5).toString('hex')}`
}

// Shared titles retain one chapter cache. Never put archived profiles on a
// book object: book summaries and the sync API must expose only the active one.
function switchFanqieProfile(state, owner) {
  for (const [index, book] of state.books.entries()) {
    if (book.source !== 'fanqie' || book.shelfOrigin === 'account') continue
    const previous = book.owner || ''
    if (previous === owner) continue
    const profiles = (state.fanqieProfiles ??= {})
    const entries = (profiles[book.id] ??= {})
    const { progress, sync, remote, finished, lastOpenedAt, shelfOrigin, removed, updates, firstUpdate, seenCount } = book
    entries['owner:' + previous] = { progress, sync, remote, finished, lastOpenedAt, shelfOrigin, removed, updates, firstUpdate, seenCount }
    const restored = entries['owner:' + owner]
    delete entries['owner:' + owner]
    state.books[index] = {
      ...book, owner, updates: 0, firstUpdate: null, seenCount: book.chapterCount, removed: false, scope: crypto.randomUUID(), shelfOrigin: 'local', remote: null, sync: null,
      finished: false, lastOpenedAt: 0, progress: { chapterIndex: 0, percent: 0, charsRead: 0, updatedAt: 0 },
      ...restored,
    }
  }
}

/** 书架条目：去掉正文，只留 Client 需要的字段。 */
export function summaryOf(book) {
  return {
    id: book.id,
    title: book.title,
    author: book.author ?? '',
    source: book.source,
    sourceId: book.sourceId ?? null,
    format: book.format,
    cover: book.cover ?? null,
    chapterCount: book.chapterCount,
    chars: book.chars,
    pages: book.pages ?? 0,
    addedAt: book.addedAt,
    lastOpenedAt: book.lastOpenedAt ?? 0,
    finished: book.finished === true,
    progress: book.progress ?? { chapterIndex: 0, percent: 0, charsRead: 0, updatedAt: 0 },
    remote: book.remote ?? null,
    sync: book.sync ?? null,
    shelfOrigin: book.shelfOrigin ?? null,
    updates: book.updates || 0,
    firstUpdate: book.firstUpdate ?? null,
    ...(book.scope ? { scope: book.scope } : {}),
  }
}

export class Store {
  // 只保留最近一本的只读正文。目录、笔记和换章请求共用一次读取与解析。
  #lastBook = null

  #revisions = new Map()
  revision(id) { return this.#revisions.get(id) || 0 }

  #invalidate(id) {
    this.#revisions.set(id, this.revision(id)+1)
    if (this.#lastBook?.id === id) this.#lastBook = null
  }

  constructor(options = {}) {
    this.root = options.root ?? process.env.LAMPLIT_HOME ?? path.join(os.homedir(), '.dsh', 'lamplit')
    this.stateFile = path.join(this.root, 'state.json')
    this.booksDir = path.join(this.root, 'books')
    this.filesDir = path.join(this.root, 'files')
    this.state = emptyState()
    this.loaded = false
    this.queue = Promise.resolve()
  }

  get storageDir() {
    return this.root
  }

  /** 串行化写入，避免并发请求互相覆盖。 */
  serialize(operation) {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async load() {
    if (this.loaded) return this.state
    if (!this.loading) this.loading = this.#readState().finally(() => { this.loading = null })
    return this.loading
  }

  async #readState() {
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw)
      this.state = this.#migrate(parsed)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.state = emptyState()
    }
    this.loaded = true
    return this.state
  }

  #migrate(parsed) {
    const base = emptyState()
    const state = { ...base, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
    state.settings = normalizeSettings(state.settings, base.settings)
    state.providers = { ...base.providers }
    for (const id of PROVIDER_IDS) {
      const stored = parsed?.providers?.[id]
      state.providers[id] = { ...emptyProvider(id), ...(stored && typeof stored === 'object' ? stored : {}) }
      state.providers[id].id = id
    }
    state.books = Array.isArray(state.books) ? state.books.filter(isBookish) : []
    // 旧书架只有在能够确认当前账号时才归入该账号。无身份的离线书架保留在本地。
    const provider = state.providers.weread
    if (parsed?.providers?.weread?.owner == null) {
      provider.owner = accountId(parseCookie(provider.cookie).get('wr_vid'))
      for (const book of state.books) {
        if (book.source === 'weread' && book.owner == null) book.owner = provider.owner
      }
    }
    // Fanqie books that predate account sync are local shelf entries. They stay
    // visible after login/logout; only copies explicitly pulled from an account
    // (shelfOrigin=account) are hidden when that account is absent or removed.
    for (const book of state.books) {
      if (book.source === 'fanqie') {
        if (!['local', 'account', 'both'].includes(book.shelfOrigin)) book.shelfOrigin = 'local'
        book.owner ??= ''
        book.scope ??= crypto.randomUUID()
        if (book.shelfOrigin === 'account' && book.remoteMissing == null) book.remoteMissing = false
      }
    }
    switchFanqieProfile(state, state.providers.fanqie.owner || '')
    const github = parsed?.github
    state.github = {
      repos: Array.isArray(github?.repos) ? github.repos.filter((item) => typeof item === 'string' && item.includes('/')) : [],
      token: typeof github?.token === 'string' ? github.token : '',
      seeded: github?.seeded === true,
    }
    const days = state.stats?.days
    state.stats = {
      seconds: Number(state.stats?.seconds) || 0,
      opened: Number(state.stats?.opened) || 0,
      days: days !== null && typeof days === 'object' ? { ...days } : {},
    }
    return state
  }

  async #persist() {
    await writeAtomic(this.stateFile, JSON.stringify(this.state, null, 2))
  }

  #visible(book) {
    if (book.source === 'weread') {
      return (book.owner || '') === (this.state.providers.weread.owner || '')
    }
    if (book.source === 'fanqie') {
      if (book.removed || (book.owner || '') !== (this.state.providers.fanqie.owner || '')) return false
      if (book.shelfOrigin === 'both' || !book.shelfOrigin || book.shelfOrigin === 'local') return true
      return book.remoteMissing !== true
    }
    return true
  }

  async stateSnapshot() {
    const state = await this.load()
    return {
      storage: this.root,
      settings: state.settings,
      shelf: state.books.filter(book => this.#visible(book)).map(summaryOf).sort(byRecent),
      providers: PROVIDER_IDS.map((id) => this.providerState(id)),
      stats: summarizeStats(state.stats),
    }
  }

  providerState(id) {
    const provider = this.state.providers[id]
    const count = this.state.books.filter((book) => this.#visible(book) && book.source === id).length
    return {
      id,
      label: id === 'weread' ? '微信读书' : id === 'fanqie' ? '番茄小说' : id,
      connected: Boolean(provider.cookie),
      readingSync: Boolean(provider.readingKey && provider.owner),
      capabilities: capabilitiesFor(id),
      progressPrecision: progressPrecisionFor(id),
      account: provider.account ?? '',
      shelfCount: count,
      lastSyncAt: provider.lastSyncAt ?? 0,
      refreshToken: provider.refreshToken === true,
      sessionValid: provider.sessionValid === undefined ? null : provider.sessionValid,
      error: provider.error ?? null,
    }
  }

  async patchSettings(patch) {
    return this.serialize(async () => {
      await this.load()
      this.state.settings = normalizeSettings(patch, this.state.settings)
      await this.#persist()
      return this.state.settings
    })
  }

  async books() {
    await this.load()
    return this.state.books.filter(book => this.#visible(book))
  }

  async book(id) {
    await this.load()
    return this.state.books.find((item) => this.#visible(item) && item.id === id) ?? null
  }

  async readBook(id) {
    const book = await this.book(id)
    if (book === null) return null
    let payload
    try {
      if (this.#lastBook?.id !== id) {
        const entry = { id }
        entry.pending = fsp.readFile(this.#bookFile(id), 'utf8').then((raw) => {
          // 超大文件只合并并发请求，避免其解析结果长期占用内存。
          if (raw.length > 16 * 1024 * 1024 && this.#lastBook === entry) this.#lastBook = null
          return JSON.parse(raw)
        }).catch((error) => {
          if (this.#lastBook === entry) this.#lastBook = null
          throw error
        })
        this.#lastBook = entry
      }
      payload = await this.#lastBook.pending
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      return { book, chapters: [] }
    }
    return {
      book,
      chapters: Array.isArray(payload.chapters) ? payload.chapters : [],
      sourceFile: payload.sourceFile ?? null,
    }
  }

  #bookFile(id) {
    return path.join(this.booksDir, `${id}.json`)
  }

  /**
   * 写入一本书（或整本替换）。
   * @param {{title?: string, author?: string, source: string, sourceId?: string|null, format: string, chapters: Array, sourceFile?: string|null, cover?: string|null}} input
   */
  async putBook(input) {
    return this.serialize(async () => {
      await this.load()
      const existing = input.id
        ? this.state.books.find((item) => this.#visible(item) && item.id === input.id)
        : this.state.books.find(
            (item) => (this.#visible(item) || (item.source === 'fanqie' && item.removed && item.owner === this.state.providers.fanqie.owner)) &&
              item.source === input.source && input.sourceId != null && item.sourceId === input.sourceId,
          )
      if (input.id && !existing) throw new ProviderError('NOTFOUND', '书籍已移除或账号已切换。')
      if (input.scope != null && existing?.scope !== input.scope) throw new ProviderError('ACCOUNT', '账号已切换。')
      const accountProvider = this.state.providers[input.source]
      if (input.owner != null && input.owner !== accountProvider?.owner) throw new ProviderError('ACCOUNT', '账号已切换。')
      // 同步后的首次打开或从书城重新打开时，目录可能增删章节。
      // 只复用同一本书中 ID 和标题都匹配、且仍可读的章节。
      const cached = new Map()
      let progress = existing?.progress
      if (!existing?.removed && existing?.format === 'online' && input.format === 'online' && existing.chapterCount > 0) {
        const previous = await this.readBook(existing.id)
        if (previous.chapters.length && !input.chapters?.length) {
          throw new Error('在线目录为空，已保留本地目录。')
        }
        const uid = previous.chapters[progress?.chapterIndex]?.chapterId
        if (uid != null) {
          const index = input.chapters.findIndex(ch => String(ch.chapterId) === String(uid))
          if (index >= 0) progress = { ...progress, chapterIndex: index }
        }
        if (input.source === 'fanqie' && previous.chapters.length) {
          const nextIds = new Set(input.chapters.map(ch => ch.chapterId))
          if (previous.chapters.some(ch => !nextIds.has(ch.chapterId))) {
            throw new ProviderError('STALE', '公开目录缺少已有章节，已保留原目录与阅读位置。')
          }
        }
        for (const chapter of previous.chapters) {
          if (chapter.chapterId && !chapter.locked && chapter.blocks?.length) {
            cached.set(String(chapter.chapterId), chapter)
          }
        }
      }
      const chapters = (input.chapters ?? []).map((chapter, index) => {
        const old = cached.get(String(chapter.chapterId))
        if (old && old.title === chapter.title && !chapter.locked && chapter.blocks == null) {
          chapter = {
            ...chapter,
            blocks: old.blocks,
            chars: old.chars,
            font: old.font,
            preview: old.preview,
            coordSource: chapter.coordSource ?? old.coordSource,
            chapterFormat: chapter.chapterFormat ?? old.chapterFormat,
            chapterIdx: chapter.chapterIdx ?? old.chapterIdx,
          }
        }
        return {
          index,
          title: chapter.title || `第 ${index + 1} 章`,
          // 在线来源的正文是懒加载的：这里的 blocks 可以为 null。
          blocks: Array.isArray(chapter.blocks) ? chapter.blocks : null,
          chars: chapter.chars ?? (Array.isArray(chapter.blocks) ? countChars(chapter.blocks) : 0),
          chapterId: chapter.chapterId ?? null,
          ...(Number.isInteger(chapter.chapterIdx) && chapter.chapterIdx > 0 ? { chapterIdx: chapter.chapterIdx } : {}),
          ...(Number.isFinite(Number(chapter.wordCount)) && Number(chapter.wordCount) > 0 ? { wordCount: Number(chapter.wordCount) } : {}),
          ...(typeof chapter.coordSource === 'string' && chapter.coordSource !== '' ? { coordSource: chapter.coordSource } : {}),
          ...(chapter.chapterFormat ? { chapterFormat: chapter.chapterFormat } : {}),
          preview: chapter.preview,
          font: chapter.font,
          locked: chapter.locked === true,
        }
      })
      // 书架的全书百分比不能用作章内比例，也不代表用户刚在本机阅读过。
      const remote = existing?.remote
      if (!progress?.updatedAt && remote?.chapterUid > 0) {
        const index = chapters.findIndex(chapter => String(chapter.chapterId) === String(remote.chapterUid))
        if (index >= 0) {
          const percent = remote.percent === 100 && index === chapters.length - 1 ? 1 : 0
          progress = { chapterIndex: index, percent, charsRead: 0, updatedAt: 0 }
        }
      }
      if (!progress?.updatedAt && remote?.itemId) {
        const index = chapters.findIndex(chapter => String(chapter.chapterId) === String(remote.itemId))
        if (index >= 0) {
          progress = {
            chapterIndex: index,
            percent: 0,
            anchor: { chapterUid: String(remote.itemId), block: Math.max(0, Number(remote.paragraphId) || 0), fraction: 0 },
            charsRead: 0,
            updatedAt: 0,
          }
        }
      }
      const chars = chapters.reduce((sum, chapter) => sum + chapter.chars, 0)
      const now = Date.now()
      const fanqieOrigin = input.source === 'fanqie'
        ? (input.shelfOrigin ?? existing?.shelfOrigin ?? 'local')
        : undefined
      if (fanqieOrigin === 'account' || fanqieOrigin === 'both') {
        if (!accountProvider?.owner || (input.owner != null && input.owner !== accountProvider.owner)) {
          throw new ProviderError('ACCOUNT', '请先连接这个番茄账号。')
        }
      }
      const record = {
        id: existing?.id ?? newBookId(),
        title: (input.title || '未命名').trim(),
        author: (input.author ?? '').trim(),
        source: input.source,
        owner: input.source === 'weread'
          ? this.state.providers.weread.owner || ''
          : input.source === 'fanqie'
            ? (input.owner ?? existing?.owner ?? this.state.providers.fanqie.owner ?? '')
            : undefined,
        ...(input.source === 'fanqie' ? { shelfOrigin: fanqieOrigin, removed: false, remoteMissing: false, scope: existing?.scope || crypto.randomUUID() } : {}),
        sourceId: input.sourceId ?? null,
        format: input.format,
        cover: typeof input.cover === 'string' && input.cover !== '' ? input.cover : (existing?.cover ?? null),
        chapterCount: chapters.length,
        chapterIds: input.format === 'online' ? chapters.map(ch => ch.chapterId) : undefined,
        remote: existing?.remote,
        sync: existing?.sync,
        tocUpdatedAt: input.source === 'fanqie' ? now : undefined,
        ...(input.format === 'online' ? { tocStale: false } : {}),
        chars,
        pages: Number(input.pages) || 0,
        addedAt: existing?.addedAt ?? now,
        lastOpenedAt: existing?.lastOpenedAt ?? 0,
        finished: existing?.finished === true,
        progress: progress ?? { chapterIndex: 0, percent: 0, charsRead: 0, updatedAt: 0 },
      }
      if (input.source === 'fanqie' || input.source === 'weread') {
        const seen = existing?.seenCount || existing?.chapterCount || chapters.length
        record.seenCount = Math.min(seen, chapters.length)
        record.updates = chapters.length - record.seenCount
        record.firstUpdate = record.updates ? record.seenCount : null
      }
      await writeAtomic(
        this.#bookFile(record.id),
        JSON.stringify({
          book: summaryOf(record),
          chapters,
          sourceFile: input.sourceFile ?? null,
        }),
      )
      this.#invalidate(record.id)
      if (existing) Object.assign(existing, record)
      else this.state.books.push(record)
      await this.#persist()
      return summaryOf(record)
    })
  }

  /** 在线来源懒加载完一章后回写。 */
  async patchChapter(id, index, blocks, title, meta = {}) {
    return this.serialize(async () => {
      await this.load()
      if (!await this.book(id)) return null
      let payload
      try {
        payload = JSON.parse(await fsp.readFile(this.#bookFile(id), 'utf8'))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        return null
      }
      const chapter = payload.chapters?.[index]
      if (!chapter) return null
      if (meta.chapterId != null && String(chapter.chapterId) !== String(meta.chapterId)) {
        throw new ProviderError('STALE', '目录已更新，请重新打开本书。')
      }
      chapter.preview = meta.preview
      chapter.font = meta.font
      if (typeof meta.coordSource === 'string' && meta.coordSource !== '') chapter.coordSource = meta.coordSource
      if (meta.chapterFormat) chapter.chapterFormat = meta.chapterFormat
      if (Number.isInteger(meta.chapterIdx) && meta.chapterIdx > 0) chapter.chapterIdx = meta.chapterIdx
      chapter.blocks = Array.isArray(blocks) ? blocks : []
      chapter.chars = countChars(chapter.blocks)
      if (typeof title === 'string' && title.trim() !== '') chapter.title = title
      await writeAtomic(this.#bookFile(id), JSON.stringify(payload))
      this.#invalidate(id)
      const book = this.state.books.find((item) => this.#visible(item) && item.id === id)
      if (book) {
        book.chars = payload.chapters.reduce((sum, item) => sum + (item.chars ?? 0), 0)
        await this.#persist()
      }
      return chapter
    })
  }

  /** 影印 PDF 之类的原始文件放在 files/ 下，按书 id 命名。 */
  async saveFile(id, buffer, extension) {
    const file = path.join(this.filesDir, `${id}.${extension}`)
    await fsp.mkdir(this.filesDir, { recursive: true })
    await fsp.writeFile(file, buffer, { mode: 0o600 })
    return file
  }

  filePath(id, extension = 'pdf') {
    return path.join(this.filesDir, `${id}.${extension}`)
  }

  /** 同步只写书架索引。首次打开时再创建正文文件，已有缓存留到目录刷新时复用。 */
  async putOnlineBooks(source, items, owner, options = {}) {
    return this.serialize(async () => {
      await this.load()
      const now = Date.now()
      const out = []
      if (owner != null && this.state.providers[source]?.owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
      const currentOwner = owner ?? this.state.providers[source]?.owner ?? ''
      const bySourceId = new Map()
      const rankById = new Map()
      const rankOf = (book) => {
        if (book.shelfOrigin === 'local' || book.shelfOrigin === 'both') return 3
        if (book.owner === currentOwner) return 2
        return book.shelfOrigin === 'account' ? 1 : 0
      }
      for (const book of this.state.books) {
        if (book.source !== source) continue
        const eligible = source === 'fanqie'
          ? book.owner === currentOwner
          : this.#visible(book)
        const key = String(book.sourceId)
        if (eligible && (rankById.get(key) ?? -1) <= rankOf(book)) {
          bySourceId.set(key, book)
          rankById.set(key, rankOf(book))
        }
      }
      const remoteIds = new Set(items.map(item => String(item.sourceId ?? item.bookId ?? '')))
      if (source === 'fanqie' && options.reconcile === true) {
        for (const book of this.state.books) {
          if (book.source !== 'fanqie' || book.owner !== currentOwner) continue
          if (remoteIds.has(String(book.sourceId))) continue
          if (book.shelfOrigin === 'both') book.shelfOrigin = 'local'
          else if (book.shelfOrigin === 'account') book.remoteMissing = true
        }
      }
      const chosenIds = new Set()
      for (const item of items) {
        const sourceId = item.sourceId === undefined || item.sourceId === null ? '' : String(item.sourceId)
        if (sourceId === '') continue
        const existing = bySourceId.get(sourceId)
        const fanqieOrigin = source === 'fanqie'
          ? (existing?.shelfOrigin === 'local' || existing?.shelfOrigin === 'both' ? 'both' : 'account')
          : undefined
        let remote
        if (source === 'fanqie') {
          const updatedAt = Number(item.updatedAt) || 0
          const normalizedTime = updatedAt > 0 && updatedAt < 1e12 ? updatedAt * 1000 : updatedAt
          const old = existing?.remote
          remote = old?.syncedAt && (old.updatedAt || 0) >= normalizedTime
            ? old
            : {
                itemId: String(item.itemId ?? item.chapterUid ?? ''),
                paragraphId: Math.max(0, Number(item.paragraphId ?? item.chapterOffset) || 0),
                percent: Math.max(0, Math.min(100, Number(item.percent) || 0)),
                updatedAt: normalizedTime,
                syncedAt: now,
              }
        } else {
          remote = existing?.remote?.syncedAt && (!item.updatedAt || Number(item.updatedAt) * (item.updatedAt < 1e12 ? 1000 : 1) <= existing.remote.updatedAt)
            ? existing.remote : {
            percent: Math.max(0, Math.min(100, Number(item.percent) || 0)),
            chapterUid: Number(item.chapterUid) || 0,
            readingTime: Number(item.readingTime) || 0,
            updatedAt: Number(item.updatedAt) || 0,
          }
        }
        const record = {
          id: existing?.id ?? newBookId(),
          title: (item.title || `未命名`).trim(),
          author: (item.author ?? '').trim(),
          source,
          sourceId,
          owner: currentOwner,
          ...(source === 'fanqie' ? { shelfOrigin: fanqieOrigin, removed: false, remoteMissing: false, scope: existing?.scope || crypto.randomUUID() } : {}),
          format: 'online',
          cover: typeof item.cover === 'string' && item.cover !== '' ? item.cover : (existing?.cover ?? null),
          tocStale: Boolean(existing?.chapterCount),
          chapterCount: existing?.chapterCount ?? 0,
          chars: existing?.chars ?? 0,
          pages: 0,
          addedAt: existing?.addedAt ?? now,
          lastOpenedAt: existing?.lastOpenedAt ?? 0,
          finished: existing?.finished === true,
          progress: existing?.progress ?? { chapterIndex: 0, percent: 0, charsRead: 0, updatedAt: 0 },
          sync: existing?.sync,
          // Progress snapshot is display-only; the transaction ledger owns sync state.
          remote,
        }
        if (existing) Object.assign(existing, record)
        else {
          this.state.books.push(record)
          bySourceId.set(sourceId, record)
        }
        chosenIds.add(record.id)
        out.push({ book: summaryOf(record), created: existing === undefined })
      }
      if (source === 'fanqie') {
        // A local import can coexist with an old hidden account copy of the
        // same source id. Once the account pulls it again, the chosen record
        // becomes 'both'; hide any leftover duplicate account copy.
        for (const book of this.state.books) {
          if (book.source !== 'fanqie' || book.owner !== currentOwner) continue
          if (remoteIds.has(String(book.sourceId)) && !chosenIds.has(book.id) && book.shelfOrigin === 'account') {
            book.remoteMissing = true
          }
        }
      }
      await this.#persist()
      return out
    })
  }

  async deleteBook(id, scope) {
    return this.serialize(async () => {
      await this.load()
      const index = this.state.books.findIndex((item) => this.#visible(item) && item.id === id)
      if (index < 0) return false
      const book = this.state.books[index]
      if (scope != null && book.scope !== scope) throw new ProviderError('ACCOUNT', '账号已切换。')
      // Another account may still need this shared chapter cache and its own history.
      if (book.source === 'fanqie' && book.shelfOrigin !== 'account' && this.state.fanqieProfiles?.[id]) {
        Object.assign(book, { removed: true, remote: null, sync: null, scope: crypto.randomUUID(),
          progress: { chapterIndex: 0, percent: 0, charsRead: 0, updatedAt: 0 }, lastOpenedAt: 0, finished: false })
        this.#invalidate(id)
        await this.#persist()
        return true
      }
      this.state.books.splice(index, 1)
      if (this.state.fanqieProfiles) delete this.state.fanqieProfiles[id]
      this.#invalidate(id)
      await this.#persist()
      await fsp.rm(this.#bookFile(id), { force: true })
      await fsp.rm(path.join(this.filesDir, `${id}.pdf`), { force: true })
      return true
    })
  }

  async touch(id) {
    return this.serialize(async () => {
      await this.load()
      const book = this.state.books.find((item) => this.#visible(item) && item.id === id)
      if (!book) return null
      book.lastOpenedAt = Date.now()
      this.state.stats.opened += 1
      await this.#persist()
      return summaryOf(book)
    })
  }

  async updateProgress({ bookId, chapterIndex, chapterUid, percent, seconds, anchor, scope }) {
    return this.serialize(async () => {
      await this.load()
      const book = this.state.books.find((item) => this.#visible(item) && item.id === bookId)
      if (!book) return null
      if (scope != null && scope !== book.scope) throw new ProviderError('ACCOUNT', '账号已切换，请重新打开本书。')
      let index = Math.max(0, Math.min(Number(chapterIndex) || 0, Math.max(book.chapterCount - 1, 0)))
      if (chapterUid != null && book.format === 'online') {
        const ids = book.chapterIds ?? (await this.readBook(bookId)).chapters.map(ch => ch.chapterId)
        index = ids.findIndex(id => String(id) === String(chapterUid))
        if (index < 0) throw new ProviderError('STALE', '章节目录已变化，已保留原阅读进度。')
      }
      let paragraph
      if (book.source === 'fanqie' && chapterUid != null && Number.isSafeInteger(anchor?.block) &&
          anchor.block >= 0 && Number.isFinite(anchor.fraction) && anchor.fraction >= 0 && anchor.fraction <= 1) {
        paragraph = { chapterUid: String(chapterUid), block: anchor.block, fraction: anchor.fraction }
      }
      const ratio = Math.max(0, Math.min(Number(percent) || 0, 1))
      const charsRead = Math.round(book.chars * ((index + ratio) / Math.max(book.chapterCount, 1)))
      book.progress = {
        chapterIndex: index,
        percent: Number(ratio.toFixed(4)),
        ...(paragraph ? { anchor: paragraph } : {}),
        charsRead,
        updatedAt: book.progress?.chapterIndex === index &&
          book.progress.percent === Number(ratio.toFixed(4)) ? book.progress.updatedAt : Date.now(),
      }
      book.lastOpenedAt = Date.now()
      const spent = Math.max(0, Math.min(Number(seconds) || 0, 3600))
      this.state.stats.seconds += spent
      if (spent > 0) {
        const key = dayKey(new Date())
        this.state.stats.days[key] = Math.round(((this.state.stats.days[key] ?? 0) + spent) * 10) / 10
      }
      await this.#persist()
      return summaryOf(book)
    })
  }

  async acknowledgeUpdates(id, scope) {
    return this.serialize(async () => {
      const book = await this.book(id)
      if (!book || book.scope !== scope) throw new ProviderError('ACCOUNT', '账号已切换。')
      book.seenCount = book.chapterCount
      book.updates = 0
      book.firstUpdate = null
      await this.#persist()
      return summaryOf(book)
    })
  }

  async restoreMissing(entries, settings, saveNotes) {
    return this.serialize(async () => {
      await this.load()
      const pending = []
      for (const entry of entries) {
        const book = await this.book(entry.id)
        if (!book || book.owner !== entry.owner || book.scope !== entry.scope) throw new ProviderError('ACCOUNT', '书架或账号已切换。')
        if (!book.progress?.updatedAt && !book.finished && entry.progress) pending.push([book, entry.progress])
      }
      const notes = await saveNotes()
      if (settings) this.state.settings = normalizeSettings(settings, this.state.settings)
      for (const [book,progress] of pending) book.progress = progress
      await this.#persist()
      return { restored: notes, positions: pending.length }
    })
  }

  async setFinished(id, finished, scope) {
    return this.serialize(async () => {
      await this.load()
      const book = this.state.books.find((item) => this.#visible(item) && item.id === id)
      if (!book) return null
      if (scope != null && scope !== book.scope) throw new ProviderError('ACCOUNT', '账号已切换。')
      book.finished = finished === true
      if (book.finished) {
        book.progress = {
          chapterIndex: Math.max(book.chapterCount - 1, 0),
          percent: 1,
          charsRead: book.chars,
          updatedAt: Date.now(),
        }
      }
      await this.#persist()
      return summaryOf(book)
    })
  }

  /** GitHub 书库配置：仓库清单 + 可选 token。 */
  async githubConfig() {
    await this.load()
    return {
      repos: [...this.state.github.repos],
      token: this.state.github.token,
      seeded: this.state.github.seeded === true,
    }
  }

  async patchGithub(patch) {
    return this.serialize(async () => {
      await this.load()
      if (Array.isArray(patch.repos)) {
        const seen = new Set()
        this.state.github.repos = patch.repos
          .map((item) => String(item).trim())
          .filter((item) => item.includes('/') && !seen.has(item) && seen.add(item))
      }
      if (typeof patch.token === 'string') this.state.github.token = patch.token.trim()
      if (typeof patch.seeded === 'boolean') this.state.github.seeded = patch.seeded
      await this.#persist()
      return { repos: [...this.state.github.repos], token: this.state.github.token }
    })
  }

  /** Persist a display projection of the sync ledger on a book record. */
  async setBookSync(id, sync, owner) {
    return this.serialize(async () => {
      await this.load()
      const book = this.state.books.find((item) => this.#visible(item) && item.id === id)
      if (!book) return null
      if (owner != null && book.owner !== owner) return null
      book.sync = sync == null ? undefined : { ...book.sync, ...sync }
      await this.#persist()
      return summaryOf(book)
    })
  }

  /**
   * Adopt a verified cloud position without passing it through updateProgress:
   * pulling a remote position is not a new local reading event or reading time.
   */
  async applyRemoteProgress(id, snapshot, remote = null, owner) {
    return this.serialize(async () => {
      await this.load()
      const book = this.state.books.find((item) => this.#visible(item) && item.id === id)
      if (!book) return null
      if (owner != null && book.owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
      const loaded = await this.readBook(id)
      const chapters = loaded?.chapters ?? []
      const index = chapters.findIndex(chapter => String(chapter.chapterId) === String(snapshot.chapterUid))
      if (index < 0) throw new ProviderError('STALE', '云端章节不在当前目录中，已保留本地位置。')
      const ratio = Math.max(0, Math.min(1, Number(snapshot.chapterRatio) || 0))
      const progress = {
        chapterIndex: index,
        percent: Number(ratio.toFixed(4)),
        charsRead: Math.round(book.chars * ((index + ratio) / Math.max(chapters.length || book.chapterCount || 1, 1))),
        updatedAt: Number(snapshot.updatedAt) || Date.now(),
      }
      if (book.source === 'fanqie') {
        progress.anchor = {
          chapterUid: String(snapshot.chapterUid),
          block: Math.max(0, Number(snapshot.paragraphIndex ?? snapshot.chapterOffset) || 0),
          fraction: Math.max(0, Math.min(1, Number(snapshot.fraction) || 0)),
        }
      }
      book.progress = progress
      book.lastOpenedAt = Date.now()
      if (remote) book.remote = remote
      await this.#persist()
      return summaryOf(book)
    })
  }

  async saveReadingSync(id, key, remote, saveNotes) {
    return this.serialize(async () => {
      const book = await this.book(id)
      if (!book || this.state.providers.weread.readingKey !== key) throw new ProviderError('ACCOUNT', '账号或授权已切换。')
      await saveNotes()
      const previous = book.remote
      const previousTime = previous?.updatedAt || 0
      if (remote && remote.updatedAt >= previousTime * (previousTime < 1e12 ? 1000 : 1)) book.remote = remote
      await this.#persist()
      return summaryOf(book)
    })
  }

  async patchProvider(id, patch, expectedOwner) {
    return this.serialize(async () => {
      await this.load()
      if (!this.state.providers[id]) return null
      const provider = this.state.providers[id]
      if (expectedOwner != null && expectedOwner !== provider.owner) throw new ProviderError('ACCOUNT', '账号已切换。')
      if (patch.owner != null && patch.owner !== provider.owner) {
        if (id === 'fanqie') {
          switchFanqieProfile(this.state, patch.owner)
          provider.userId = ''
        }
        provider.readingKey = ''
        this.#lastBook = null
      }
      Object.assign(provider, patch)
      await this.#persist()
      return this.providerState(id)
    })
  }

  async providerRecord(id) {
    await this.load()
    return this.state.providers[id] ?? null
  }
}

function isBookish(book) {
  return book !== null && typeof book === 'object' && typeof book.id === 'string' && typeof book.title === 'string'
}

function dayKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 今日 / 本周 / 连续天数，给界面直接用。 */
export function summarizeStats(stats) {
  const days = stats?.days ?? {}
  const now = new Date()
  const todaySeconds = Number(days[dayKey(now)] ?? 0)
  let weekSeconds = 0
  for (let offset = 0; offset < 7; offset += 1) {
    const date = new Date(now)
    date.setDate(now.getDate() - offset)
    weekSeconds += Number(days[dayKey(date)] ?? 0)
  }
  let streak = 0
  for (let offset = 0; offset < 400; offset += 1) {
    const date = new Date(now)
    date.setDate(now.getDate() - offset)
    const value = Number(days[dayKey(date)] ?? 0)
    if (offset === 0 && value <= 0) continue // 今天还没读不算断
    if (value > 0) streak += 1
    else break
  }
  return {
    seconds: stats?.seconds ?? 0,
    opened: stats?.opened ?? 0,
    today: Math.round(todaySeconds),
    week: Math.round(weekSeconds),
    streak,
    days,
  }
}

function byRecent(left, right) {
  return (right.lastOpenedAt || right.addedAt) - (left.lastOpenedAt || left.addedAt)
}

export function countChars(blocks) {
  if (!Array.isArray(blocks)) return 0
  let total = 0
  for (const block of blocks) {
    if (typeof block?.x === 'string') total += block.x.length
  }
  return total
}
