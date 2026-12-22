/**
 * `/lamplit/api/*` 路由。
 *
 * 只有同源 fetch 会打到这里；不需要 CORS，也不往外网暴露额外信息。
 * 响应统一 `{ok:true, ...}` / `{ok:false, code, error}`。
 */
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

import { createReadingDesk } from './reading-desk.js'
import { backup, restore } from './archive.js'
import { createAi } from './ai.js'
import { parseEpub } from './epub.js'
import { ProviderError, parseCookie } from './http.js'
import { fanqie } from './providers/fanqie.js'
import { createFanqieAccount } from './providers/fanqie-account.js'
import { accountId, readingSync } from './providers/reading-sync.js'
import { capabilitiesFor } from './providers/capabilities.js'
import { locateWereadRange, wereadOffsetToRatio } from './providers/weread-coord.js'
import { SYNC_STATES } from './sync/ledger.js'
import { SyncLedger } from './sync/ledger.js'
import { SyncEngine } from './sync/engine.js'
import { parseMarkdown } from './markdown.js'
import { Notes, notesToMarkdown, shelfToMarkdown } from './notes.js'
import { Store, summaryOf } from './store.js'
import { parsePlainText } from './txt.js'
import * as github from './sources/github.js'
import { qrDisplay } from './qr-display.js'
import { completeQrLogin, startQrLogin } from './vendor/weread/qr-login.js'
import { createWereadProvider } from './providers/weread.js'

const PREFIX = '/lamplit'
const MAX_BODY_BYTES = 120 * 1024 * 1024

/** PDF 分析器按需加载：没导入 PDF 的书不需要付这份启动成本。 */
let pdfAnalyzer
async function loadPdfAnalyzer() {
  if (pdfAnalyzer === undefined) {
    const module = await import('./pdf.js')
    pdfAnalyzer = module.analyzePdf
  }
  return pdfAnalyzer
}


/** 自己的版本号，以及 npm 上的最新版（6 小时缓存，失败不影响任何功能）。 */
const packageFile = new URL('../package.json', import.meta.url)
let ownVersion = null
async function currentVersion() {
  if (ownVersion !== null) return ownVersion
  try {
    ownVersion = String(JSON.parse(await fsp.readFile(packageFile, 'utf8')).version || '0.0.0')
  } catch {
    ownVersion = '0.0.0'
  }
  return ownVersion
}

let versionProbe = { at: 0, latest: '', error: null }
const VERSION_TTL = 6 * 60 * 60 * 1000

function compareVersions(left, right) {
  const parse = (value) => String(value || '').split('-')[0].split('.').map((part) => Number.parseInt(part, 10) || 0)
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] || 0) > (b[index] || 0)) return 1
    if ((a[index] || 0) < (b[index] || 0)) return -1
  }
  return 0
}

async function probeLatestVersion() {
  const now = Date.now()
  if (versionProbe.at > 0 && now - versionProbe.at < VERSION_TTL) return versionProbe
  try {
    const response = await fetch('https://registry.npmjs.org/dsh-lamplit/latest', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const payload = await response.json()
    versionProbe = { at: now, latest: String(payload?.version ?? ''), error: null }
  } catch (error) {
    versionProbe = { at: now, latest: versionProbe.latest, error: error?.message ?? String(error) }
  }
  return versionProbe
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function fail(code, message, status = 400, extra = {}) {
  // 额外字段在前：`details.code` 之类的上游信息不能盖住我们自己的 code。
  return json({ ...extra, ok: false, code, error: message }, status)
}

function tocOf(book, chapters) {
  return chapters.map((chapter, index) => ({
    index,
    title: chapter.title || `第 ${index + 1} 章`,
    l: 1,
    chapterId: chapter.chapterId ?? null,
    chars: chapter.chars ?? 0,
    locked: chapter.locked === true,
  }))
}

function stripExtension(name) {
  return String(name ?? '')
    .replace(/\.[^.]+$/, '')
    .trim()
}

function kindOf(name) {
  const extension = String(name ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  if (extension === 'md' || extension === 'markdown' || extension === 'mdown') return 'md'
  if (extension === 'txt' || extension === 'text') return 'txt'
  if (extension === 'pdf') return 'pdf'
  if (extension === 'epub') return 'epub'
  if (extension === 'mobi' || extension === 'azw' || extension === 'azw3' || extension === 'kfx' || extension === 'lit') {
    return 'kindle'
  }
  return ''
}

/** 从最近在读的书里挑一句 12–80 字的正文，按天固定，不重复。 */
async function dailyQuote(store) {
  const books = (await store.books()).slice().sort((left, right) => (right.lastOpenedAt || right.addedAt) - (left.lastOpenedAt || left.addedAt))
  const today = new Date()
  const seed = today.getFullYear() * 1000 + today.getMonth() * 40 + today.getDate()
  for (const book of books.slice(0, 6)) {
    const loaded = await store.readBook(book.id)
    const chapters = loaded?.chapters ?? []
    if (chapters.length === 0) continue
    const order = [chapters[book.progress?.chapterIndex ?? 0], ...chapters].filter(Boolean)
    for (const chapter of order.slice(0, 8)) {
      const lines = (chapter.blocks ?? [])
        .filter((block) => block.t === 'p' && typeof block.x === 'string' && block.x.length >= 12 && block.x.length <= 80)
        .map((block) => block.x)
      if (lines.length === 0) continue
      return {
        text: lines[seed % lines.length],
        bookId: book.id,
        bookTitle: book.title,
        author: book.author ?? '',
        chapterTitle: chapter.title ?? '',
      }
    }
  }
  return null
}

function importedBook(parsed, { name, source = 'local', sourceId = null, format, sourceFile = null }) {
  return {
    title: parsed.title || stripExtension(name) || '未命名',
    author: parsed.author ?? '',
    source,
    sourceId,
    format,
    sourceFile,
    chapters: parsed.chapters,
  }
}

export function createApi({ ctx, config = {} }) {
  const store = new Store({ root: typeof config.root === 'string' && config.root !== '' ? config.root : undefined })
  const notes = new Notes(store.storageDir)
  const ai = createAi({ ctx })
  const desk = createReadingDesk({ctx,store,ai,visibleNotes})
  const ledger = new SyncLedger(store.storageDir)
  const fanqieAccount = createFanqieAccount({
    readRecord: () => store.providerRecord('fanqie'),
    patchRecord: (patch) => store.patchProvider('fanqie', patch),
  })
  const fanqieProvider = {}
  for (const key of Reflect.ownKeys(fanqieAccount)) Object.defineProperty(fanqieProvider, key, Object.getOwnPropertyDescriptor(fanqieAccount, key))
  Object.assign(fanqieProvider, fanqie)
  const providers = {
    fanqie: fanqieProvider,
    weread: createWereadProvider({
      readRecord: () => store.providerRecord('weread'),
      persistCookie: (cookie) => store.patchProvider('weread', { cookie }).catch(() => {}),
    }),
  }
  const syncEngine = new SyncEngine({
    store,
    ledger,
    providerFor: (id) => providers[id],
    recordFor: (id) => store.providerRecord(id),
    verifyDelays: Array.isArray(config.verifyDelays) ? config.verifyDelays : undefined,
    maxReplays: Number.isInteger(config.maxReplays) ? config.maxReplays : undefined,
  })
  const browseCache = { weread: null, fanqie: null }
  // 同一本书只允许最后发起的刷新提交快照，防止迟到的旧请求把已删除的划线加回来。
  const refreshes = new Map()
  async function refreshReading(book, key, fetchSnapshot, highlightsOnly) {
    const id = book.id
    const revision = Symbol()
    refreshes.set(id, revision)
    try {
      const snapshot = await fetchSnapshot()
      if (snapshot.remote?.chapterUid > 0) {
        const loadedNow = await store.readBook(id)
        const remoteChapter = loadedNow?.chapters?.find(ch => String(ch.chapterId) === String(snapshot.remote.chapterUid))
        if (remoteChapter?.coordSource && snapshot.remote.chapterOffset > 0) {
          snapshot.remote = { ...snapshot.remote, chapterRatio: wereadOffsetToRatio(remoteChapter, snapshot.remote.chapterOffset) }
        }
      }
      const saved = await store.saveReadingSync(id, key, snapshot.remote, async () => {
        if (refreshes.get(id) !== revision) throw new ProviderError('SYNC', '本次结果已由更新的请求替代。')
        if (snapshot.notes) return notes.replaceCloud(id, await filterTombstoned(id, snapshot.notes), highlightsOnly)
      })
      if (snapshot.remote?.chapterUid > 0) {
        await syncEngine.seedBaseline(id, {
          chapterUid: String(snapshot.remote.chapterUid),
          chapterOffset: snapshot.remote.chapterOffset,
          wholePercent: snapshot.remote.percent,
          updatedAt: snapshot.remote.updatedAt,
          source: 'weread',
        }).catch(() => {})
      }
      const items = await visibleNotes(id)
      if (refreshes.get(id) !== revision || !await store.book(id)) throw new ProviderError('ACCOUNT', '书籍或账号已切换。')
      return { book: saved, notes: items, progressFailed: !!snapshot.progressFailed, marksFailed: !!snapshot.marksFailed, marksIssue: snapshot.marksIssue }
    } finally {
      if (refreshes.get(id) === revision) refreshes.delete(id)
    }
  }

  /**
   * 首次使用时预置一个公版书仓库。
   * 为什么不预置那些几万星的「XX 全集」：里面基本是未授权的扫描件，
   * 内置成默认等于替人分发。要接哪个仓库，设置里加一行就行。
   */
  /** 仓库在界面上要拆成 owner / repo / path 三段显示。 */
  const repoView = (spec) => {
    try {
      const parsed = github.parseSpec(spec)
      return { spec: github.specOf(parsed), owner: parsed.owner, repo: parsed.repo, path: parsed.path }
    } catch {
      const [owner = '', repo = ''] = String(spec).split('/')
      return { spec: String(spec), owner, repo, path: '' }
    }
  }
  const repoViews = (list) => list.map(repoView)

  const DEFAULT_GITHUB_REPOS = [
    'Dujltqzv/Some-Many-Books',        // 25.8k★ · 109 PDF
    '0voice/expert_readed_books',      // 12.8k★ · 369 PDF + 100 EPUB + 24 TXT
    'CyberCommy/geektime-books',       // 13.4k★ · 153 EPUB
    'hehonghui/awesome-english-ebooks',// 39.3k★ · 163 EPUB + 143 PDF + 157 MD
  ]
  let seededGithub = false
  async function ensureGithubDefaults() {
    if (seededGithub) return
    seededGithub = true
    const config = await store.githubConfig()
    if (config.seeded) return
    await store.patchGithub({ repos: [...new Set([...DEFAULT_GITHUB_REPOS, ...config.repos])], seeded: true })
  }

  const logger = ctx?.logger

  /** 扫码会话：uid → 后台登录任务的状态。 */
  const qrSessions = new Map()

  /**
   * 在线目录清洗：去掉「封面/版权信息」这类占位章，并把连续同名章合并成最后一条
   * （微信读书里常见「南山经（标题页）+ 南山经（正文）」两连，留着两个目录项很别扭）。
   */
  function normalizeOnlineToc(chapters) {
    const skip = new Set(['封面', '版权信息', '扉页', '插页', '目录'])
    const flat = (chapters || []).filter((chapter) => !skip.has(String(chapter.title || '').trim()))
    const out = []
    for (const chapter of flat) {
      const previous = out[out.length - 1]
      if (previous && String(previous.title).trim() === String(chapter.title).trim()) out[out.length - 1] = chapter
      else out.push(chapter)
    }
    return out
  }

  /** 在线来源的书第一次被打开时，把目录补上（同步阶段只写 metadata）。 */
  async function ensureToc(book) {
    if (book.source === 'local' || !book.sourceId) return null
    const provider = providers[book.source]
    if (!provider) return null
    const toc = await provider.toc({ bookId: book.sourceId })
    const chapters = book.source === 'fanqie' ? toc.chapters : normalizeOnlineToc(toc.chapters)
    await store.putBook({
      id: book.id, scope: book.scope,
      title: book.title,
      author: book.author,
      cover: book.cover,
      source: book.source,
      sourceId: book.sourceId,
      format: 'online',
      chapters: chapters.map((chapter) => ({
        title: chapter.title,
        chapterId: chapter.chapterId,
        ...(Number.isInteger(chapter.chapterIdx) && chapter.chapterIdx > 0 ? { chapterIdx: chapter.chapterIdx } : {}),
        ...(Number.isFinite(Number(chapter.wordCount)) && Number(chapter.wordCount) > 0 ? { wordCount: Number(chapter.wordCount) } : {}),
        locked: chapter.locked === true,
        blocks: null,
      })),
    })
    return { ...toc, chapters }
  }

  /** 拉一次书架并把没见过的书写进书架（扫码成功后也自动跑一次）。 */
  async function syncShelf(providerId) {
    const provider = providers[providerId]
    const generation = provider.generation
    const { owner } = await store.providerRecord(providerId)
    let shelf = []
    try {
      shelf = await provider.shelf()
    } catch (error) {
      if (generation === provider.generation) {
        await store.patchProvider(providerId, {
          error: error?.message ?? String(error),
          ...(error?.code === 'AUTH' ? { sessionValid: false } : {}),
        })
      }
      throw error
    }
    if (generation !== provider.generation) throw new ProviderError('AUTH', '连接已切换，请重新同步。')
    const written = await store.putOnlineBooks(providerId, shelf, owner, { reconcile: providerId === 'fanqie' })
    if (generation !== provider.generation) throw new ProviderError('AUTH', '连接已切换，请重新同步。')
    if (providerId === 'fanqie' && owner) {
      await ledger.patchShelf(providerId, owner, { lastSyncAt: Date.now(), remoteIds: shelf.map(item => item.sourceId) })
    }
    const added = written.filter((entry) => entry.created).length
    const state = await store.patchProvider(providerId, { error: null, sessionValid: true, lastSyncAt: Date.now() })
    return { provider: state, added, updated: written.length - added, shelf }
  }

  async function handle(request) {
    let url
    try {
      url = new URL(request.url)
    } catch {
      return fail('BADREQ', '请求地址不合法。', 400)
    }
    if (!url.pathname.startsWith(PREFIX)) return fail('NOTFOUND', '没有这个接口。', 404)
    const route = url.pathname.slice(PREFIX.length) || '/'
    const method = request.method.toUpperCase()

    try {
      return await dispatch({ method, route, url, request })
    } catch (error) {
      if (error instanceof ProviderError) {
        return fail(error.code, error.message, error.code === 'AUTH' ? 401 : 400, error.details)
      }
      logger?.warn?.('[lamplit] %s %s 失败：%s', method, route, error?.stack ?? String(error))
      return fail('INTERNAL', error?.message ?? String(error), 500)
    }
  }

  async function readBytes(request) {
    const length = Number(request.headers.get('content-length') ?? 0)
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      throw new ProviderError('BADREQ', '文件太大了（上限 120MB）。')
    }
    if (!request.body) return Buffer.alloc(0)
    const chunks = []
    let size = 0
    for await (const chunk of request.body) {
      size += chunk.byteLength
      if (size > MAX_BODY_BYTES) throw new ProviderError('BADREQ', '文件太大了（上限 120MB）。')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  }

  async function readBody(request) {
    const text = (await readBytes(request)).toString('utf8')
    if (text.trim() === '') return {}
    try {
      return JSON.parse(text)
    } catch {
      throw new ProviderError('BADREQ', '请求体不是合法 JSON。')
    }
  }

  /** 解析一个文件；返回 { book, toc, warnings, pages } 或抛 ProviderError。 */
  async function importBuffer(buffer, name, extra = {}) {
    const meta = { source: 'local', sourceId: null, ...extra }
    const kind = kindOf(name)
    const fallbackTitle = stripExtension(name)

    if (kind === 'kindle') {
      throw new ProviderError(
        'FORMAT',
        'MOBI / AZW3 / KFX 是亚马逊私有容器，常规阅读器也是先转格式再读。用 Calibre 的 ebook-convert 把它转成 EPUB，再导入灯下。',
      )
    }
    if (kind === '') throw new ProviderError('FORMAT', '支持 .md / .txt / .pdf / .epub。')

    if (kind === 'md') {
      const parsed = parseMarkdown(buffer.toString('utf8'), { fallbackTitle })
      const book = await store.putBook(importedBook(parsed, { name, format: 'md', ...meta }))
      return { book, parsed }
    }
    if (kind === 'txt') {
      const parsed = parsePlainText(buffer.toString('utf8'), { fallbackTitle })
      const book = await store.putBook(importedBook(parsed, { name, format: 'txt', ...meta }))
      return { book, parsed }
    }
    if (kind === 'epub') {
      let parsed
      try {
        parsed = parseEpub(buffer)
      } catch (error) {
        throw new ProviderError('FORMAT', `这本 EPUB 读不动：${error?.message ?? String(error)}`)
      }
      const book = await store.putBook(importedBook(parsed, { name, format: 'epub', ...meta }))
      return { book, parsed }
    }

    // PDF：有文字层就排版，没有就走影印渲染。
    const analyze = await loadPdfAnalyzer()
    const analysis = analyze(new Uint8Array(buffer), { fallbackTitle })
    if (analysis.mode === 'scan') {
      const book = await store.putBook({
        title: analysis.title || fallbackTitle || '影印 PDF',
        author: '',
        source: meta.source,
        sourceId: meta.sourceId,
        format: 'pdf-scan',
        chapters: [],
        pages: analysis.pageCount,
      })
      await store.saveFile(book.id, buffer, 'pdf')
      return { book: { ...book, pages: analysis.pageCount }, parsed: { chapters: [], warnings: analysis.warnings } }
    }
    const book = await store.putBook({
      ...importedBook(analysis, { name, format: 'pdf', ...meta }),
      pages: analysis.pageCount,
    })
    return { book, parsed: { ...analysis, warnings: analysis.warnings } }
  }

  async function visibleNotes(bookId, copies = false) {
    const hidden = await tombstonedRemoteIds(bookId)
    const books = new Map((await store.books()).map(book => [book.id, book]))
    const { owner, userId } = await store.providerRecord('fanqie')
    // Filter before merging local and cloud copies, including exports and counts.
    const visible = note => {
      const book = books.get(note.bookId)
      if (!book) return false
      if (book.source !== 'fanqie') return true
      if (note.owner != null) return note.owner === (owner || '')
      if (note.origin || note.remoteCommentId) return !!owner && !!userId && String(note.remoteUserId) === String(userId)
      return !owner
    }
    const items = (await notes.list({ bookId, copies, visible })).filter(item => {
      if (!item.origin) return true
      const id = String(item.remoteId || item.reviewId || item.remoteCommentId || '')
      return !hidden.has(id)
    })
    if ((await store.providerRecord('fanqie')).owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
    const indexes = new Map()
    return items.filter(item => books.has(item.bookId)).map(item => {
      const ids = books.get(item.bookId).chapterIds
      if (!ids || item.chapterUid == null) return item
      if (!indexes.has(item.bookId)) indexes.set(item.bookId, new Map(ids.map((uid, i) => [String(uid), i])))
      const chapterIndex = indexes.get(item.bookId).get(String(item.chapterUid)) ?? -1
      return { ...item, chapterIndex }
    })
  }

  async function tombstonedRemoteIds(bookId) {
    const hidden = new Set()
    for (const providerId of ['weread', 'fanqie']) {
      const record = await store.providerRecord(providerId)
      if (!record?.owner) continue
      const rows = await ledger.tombstones(providerId, record.owner)
      for (const row of Object.values(rows)) {
        if (row.bookId === bookId && row.remoteId) hidden.add(String(row.remoteId))
      }
    }
    return hidden
  }

  async function filterTombstoned(bookId, items) {
    const hidden = await tombstonedRemoteIds(bookId)
    return items.filter(item => {
      const id = String(item.remoteId || item.reviewId || item.remoteCommentId || '')
      return !id || !hidden.has(id)
    })
  }

  async function dispatch({ method, route, url, request }) {
    if (route === '/api/reading/key' && method === 'POST') {
      const body = await readBody(request)
      const { owner, cookie } = await store.providerRecord('weread')
      const key = String(body.key ?? '').trim()
      if (key) {
        if (!cookie || !owner) throw new ProviderError('ACCOUNT', '请先用同一账号扫码连接微信读书。')
        if (!/^wrk-[^\s]{1,512}$/.test(key)) throw new ProviderError('SYNC', '请填写微信读书官方 API Key。')
        await readingSync(key).verify(owner)
      }
      const provider = await store.patchProvider('weread', { readingKey: key }, owner)
      return json({ ok: true, provider })
    }

    const reading = /^\/api\/reading\/([A-Za-z0-9_]+)\/(basic|sync|popular|reviews|replies|thoughts)$/.exec(route)
    if (reading && method === 'POST') {
      const [, id, action] = reading
      const loaded = await store.readBook(id)
      if (!loaded || loaded.book.source !== 'weread') return fail('NOTFOUND', '当前账号没有这本微信读书书籍。', 404)
      const { book, chapters } = loaded
      const { owner, readingKey } = await store.providerRecord('weread')
      if (action === 'basic') {
        if (!owner || owner !== book.owner) return fail('ACCOUNT', '请重新扫码连接微信读书。')
        const data = await refreshReading(book, readingKey, () => providers.weread.reading(book, chapters), true)
        return json({ ok: true, ...data })
      }
      if (action === 'sync') {
        if (!owner || !readingKey || owner !== book.owner) return fail('SYNC', '请在设置中连接阅读同步。')
        const client = readingSync(readingKey)
        const data = await refreshReading(book, readingKey, () => client.personal(book, chapters), false)
        const active = await store.providerRecord('weread')
        if (active.owner !== owner || active.readingKey !== readingKey || !await store.book(id)) {
          return fail('ACCOUNT', '账号或授权已切换。')
        }
        return json({ ok: true, ...data })
      }
      if (!owner || owner !== book.owner) return fail('ACCOUNT', '请重新扫码连接微信读书。')
      const body = await readBody(request)
      const useKey = Boolean(readingKey) && action !== 'thoughts'
      const client = useKey ? readingSync(readingKey) : null
      let data
      if (action === 'popular') {
        const chapter = chapters[Number(body.index)]
        const uid = chapter?.chapterId
        if (!Number.isSafeInteger(Number(uid)) || Number(uid) <= 0) return fail('BADREQ', '没有对应章节。')
        data = client
          ? { items: await client.popular(book.sourceId, uid) }
          : await providers.weread.popular({ book, chapter, chapters })
      } else if (action === 'thoughts') {
        const chapter = chapters[Number(body.index)]
        const uid = chapter?.chapterId
        if (!Number.isSafeInteger(Number(uid)) || Number(uid) <= 0) return fail('BADREQ', '没有对应章节。')
        data = await providers.weread.chapterThoughts({
          book,
          chapter,
          chapters,
          range: String(body.range ?? '').trim(),
        })
      } else if (action === 'reviews') {
        const offset = Number(body.next ?? 0)
        if (!Number.isInteger(offset) || offset < 0 || offset >= 100) return fail('BADREQ', '无效的书评页码。')
        data = client
          ? await client.reviews(book.sourceId, offset, body.synckey ?? 0)
          : await providers.weread.reviews({ book, maxIdx: offset, synckey: body.synckey ?? 0 })
      } else {
        let reviewId = String(body.reviewId ?? '').trim()
        if (!reviewId) {
          const note = (await visibleNotes(id)).find(item => item.id === body.noteId && item.origin === 'weread')
          reviewId = String(note?.reviewId ?? '').trim()
        }
        if (!reviewId) return fail('NOTFOUND', '没有找到这条想法。', 404)
        data = {
          items: client
            ? await client.replies(reviewId)
            : await providers.weread.replies(reviewId),
        }
      }
      const active = await store.providerRecord('weread')
      if (active.owner !== owner || (useKey && active.readingKey !== readingKey) || !await store.book(id)) {
        return fail('ACCOUNT', '账号或授权已切换。')
      }
      return json({ ok: true, ...data })
    }

    if (route === '/api/backup' && method === 'GET') return json({ok:true, data:await backup(store,visibleNotes)})
    if (route === '/api/restore' && method === 'POST') {
      const body = await readBody(request)
      return json({ok:true, ...await restore(store,notes,body.data,body.settings === true)})
    }

    const tool = /^\/api\/book\/([a-zA-Z0-9_]+)\/(search|study|updates|seen|usage|clear|share)$/.exec(route)
    if (tool && method === 'POST') {
      const [,id,action] = tool
      const body = await readBody(request)
      const book = await store.book(id)
      if (!book || book.scope !== body.scope) return fail('ACCOUNT','书架或账号已切换。')
      if (action === 'seen') return json({ok:true, book:await store.acknowledgeUpdates(id,body.scope)})
      if (action === 'updates') {
        if (!['fanqie','weread'].includes(book.source)) return fail('BADREQ','仅在线书籍支持追更。')
        await ensureToc(book)
        const saved = await store.book(id)
        if (!saved || saved.scope !== body.scope) return fail('ACCOUNT','账号已切换。')
        return json({ok:true, book:summaryOf(saved)})
      }
      if (['usage','clear'].includes(action) || (action==='share' && !body.allow)) {
        return json({ok:true,...await desk.run(action,book,[],body)})
      }
      const loaded = await store.readBook(id)
      if (!loaded || loaded.book.scope !== body.scope) return fail('ACCOUNT','账号已切换。')
      const result = await desk.run(action,book,loaded.chapters,body)
      const current = await store.book(id)
      if (!current || current.scope !== body.scope) return fail('ACCOUNT','账号已切换。')
      return json({ok:true,...result})
    }

    // ---- Sync engine -------------------------------------------------------
    if (method === 'GET' && route === '/api/sync/status') {
      const summaries = []
      for (const id of ['weread', 'fanqie']) {
        const record = await store.providerRecord(id)
        if (!record?.owner) continue
        summaries.push({
          provider: id,
          owner: record.owner,
          capabilities: capabilitiesFor(id),
          summary: await ledger.summary(id, record.owner),
          progress: Object.values(await ledger.allProgress(id, record.owner)).reduce((counts, row) => {
            counts[row.status] = (counts[row.status] || 0) + 1
            return counts
          }, {}),
        })
      }
      return json({ ok: true, states: Object.values(SYNC_STATES), summaries })
    }

    const syncBookMatch = /^\/api\/sync\/books\/([A-Za-z0-9_]+)(?:\/(notes|comments|resolve))?$/.exec(route)
    if (syncBookMatch) {
      const [, id, action] = syncBookMatch
      const book = await store.book(id)
      if (!book) return fail('NOTFOUND', '当前账号没有这本书。', 404)
      if (method === 'GET' && !action) {
        const record = await store.providerRecord(book.source)
        const progress = record?.owner ? await ledger.progress(book.source, record.owner, id) : null
        const noteRows = record?.owner ? await ledger.notes(book.source, record.owner, id) : {}
        const counts = {}
        for (const row of Object.values(noteRows)) counts[row.status] = (counts[row.status] || 0) + 1
        return json({ ok: true, book: summaryOf(book), capabilities: capabilitiesFor(book.source), progress, notes: counts })
      }
      if (method === 'POST' && !action) {
        const body = await readBody(request)
        if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
        const result = await syncEngine.syncBook(id, {
          direction: body.direction === 'pull' ? 'pull' : 'both',
          choice: body.choice === 'local' || body.choice === 'remote' ? body.choice : undefined,
          force: body.force === true,
        })
        if (result.book) result.book = summaryOf(result.book)
        return json(result)
      }
      if (method === 'POST' && action === 'resolve') {
        const body = await readBody(request)
        if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
        const result = await syncEngine.resolveConflict(id, body.choice)
        if (result.book) result.book = summaryOf(result.book)
        return json(result)
      }
      if (method === 'POST' && action === 'notes') {
        const body = await readBody(request)
        if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
        const result = book.source === 'fanqie'
          ? await syncEngine.syncFanqieComments(id, { notes, retryFailed: body.retryFailed === true, chapterIndex: Number.isInteger(body.chapterIndex) ? body.chapterIndex : undefined })
          : await syncEngine.syncAnnotations(id, { notes, deletesOnly: body.deletesOnly === true, retryFailed: body.retryFailed === true })
        const saved = await store.book(id)
        if (book.scope !== saved?.scope) return fail('ACCOUNT', '账号已切换。')
        return json({ ...result, book: saved ? summaryOf(saved) : null })
      }
      if (method === 'POST' && action === 'comments') {
        if (book.source !== 'fanqie') return fail('UNSUPPORTED', '只有番茄小说支持段评同步。', 400)
        const body = await readBody(request)
        if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
        const result = await syncEngine.syncFanqieComments(id, { notes, retryFailed: body.retryFailed === true, chapterIndex: Number.isInteger(body.chapterIndex) ? body.chapterIndex : undefined })
        const saved = await store.book(id)
        if (book.scope !== saved?.scope) return fail('ACCOUNT', '账号已切换。')
        return json({ ...result, book: saved ? summaryOf(saved) : null })
      }
      return fail('BADREQ', '不支持的同步操作。', 400)
    }

    // ---- 状态与设置 ---------------------------------------------------------
    if (method === 'GET' && route === '/api/state') {
      const snapshot = await store.stateSnapshot()
      const counts = new Map()
      for (const note of await visibleNotes()) counts.set(note.bookId, (counts.get(note.bookId) || 0) + 1)
      return json({
        ok: true,
        ...snapshot,
        shelf: snapshot.shelf.map((book) => ({ ...book, notes: counts.get(book.id) ?? 0 })),
      })
    }
    if (method === 'POST' && route === '/api/settings') {
      const body = await readBody(request)
      const settings = await store.patchSettings(body.patch ?? body)
      return json({ ok: true, settings })
    }

    // ---- 导入 ---------------------------------------------------------------
    if (method === 'POST' && route === '/api/import') {
      let name
      let buffer
      if (request.headers.get('content-type') === 'application/octet-stream') {
        try {
          name = decodeURIComponent(request.headers.get('x-lamplit-name') ?? '').trim()
        } catch {
          throw new ProviderError('BADREQ', '无法识别文件名。')
        }
        buffer = await readBytes(request)
      } else {
        // 兼容尚未更新的客户端。
        const body = await readBody(request)
        name = String(body.name ?? '').trim()
        buffer = Buffer.from(String(body.dataBase64 ?? ''), 'base64')
      }
      if (!buffer.length) throw new ProviderError('BADREQ', '文件内容是空的。')
      const { book, parsed } = await importBuffer(buffer, name)
      const loaded = await store.readBook(book.id)
      return json({
        ok: true,
        book,
        toc: tocOf(book, loaded?.chapters ?? []),
        warnings: parsed.warnings ?? [],
        pages: parsed.pageCount ?? book.pages ?? 0,
      })
    }

    if (method === 'POST' && route === '/api/import-path') {
      const body = await readBody(request)
      const filePath = String(body.path ?? '').trim()
      if (filePath === '') throw new ProviderError('BADREQ', '缺少文件路径。')
      const stats = await fsp.stat(filePath).catch(() => null)
      if (!stats || !stats.isFile()) throw new ProviderError('NOTFOUND', `找不到文件：${filePath}`)
      if (stats.size > MAX_BODY_BYTES) throw new ProviderError('BADREQ', '文件超过 120MB。')
      const buffer = await fsp.readFile(filePath)
      const { book, parsed } = await importBuffer(buffer, path.basename(filePath))
      const loaded = await store.readBook(book.id)
      return json({ ok: true, book, toc: tocOf(book, loaded?.chapters ?? []), warnings: parsed.warnings ?? [] })
    }

    // 粘贴正文：番茄正文有字体反爬时的逃生口，也方便贴一段文章。
    if (method === 'POST' && route === '/api/import-text') {
      const body = await readBody(request)
      const text = String(body.text ?? '').trim()
      if (text === '') throw new ProviderError('BADREQ', '正文是空的。')
      const title = String(body.title ?? '').trim() || '粘贴的一章'
      const parsed = parsePlainText(text, { fallbackTitle: title, author: String(body.author ?? '').trim() })
      const book = await store.putBook(importedBook(parsed, { name: `${title}.txt`, format: 'txt', source: 'local' }))
      const loaded = await store.readBook(book.id)
      return json({ ok: true, book, toc: tocOf(book, loaded?.chapters ?? []) })
    }

    // ---- 原始文件（影印 PDF 用） -------------------------------------------
    const fileMatch = /^\/api\/book\/([A-Za-z0-9_]+)\/file$/.exec(route)
    if (fileMatch && method === 'GET') {
      const id = fileMatch[1]
      const book = await store.book(id)
      if (book === null) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
      const file = store.filePath(id, 'pdf')
      const stats = await fsp.stat(file).catch(() => null)
      if (!stats) return fail('NOTFOUND', '这本书没有保存原始文件。', 404)
      const total = stats.size
      const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('range') ?? '')
      if (range && (range[1] || range[2])) {
        const suffix = range[1] === ''
        const start = suffix ? Math.max(total - Number(range[2]), 0) : Number(range[1])
        const end = suffix || !range[2] ? total - 1 : Math.min(Number(range[2]), total - 1)
        if (start > end || start >= total) {
          return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
        }
        return new Response(Readable.toWeb(createReadStream(file, { start, end })), {
          status: 206,
          headers: {
            'content-type': 'application/pdf',
            'content-length': String(end - start + 1),
            'content-range': `bytes ${start}-${end}/${total}`,
            'accept-ranges': 'bytes',
            'cache-control': 'private, max-age=3600',
          },
        })
      }
      return new Response(Readable.toWeb(createReadStream(file)), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-length': String(total),
          'content-disposition': `inline; filename="${encodeURIComponent(book.title)}.pdf"`,
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=3600',
        },
      })
    }

    // ---- 今日一句（从你自己在读的书里取，不编） ----------------------------
    if (method === 'GET' && route === '/api/quote') {
      const quote = await dailyQuote(store)
      return json({ ok: true, quote })
    }

    // ---- 导出 ---------------------------------------------------------------
    if (method === 'GET' && route === '/api/notes/export') {
      const bookId = url.searchParams.get('bookId') ?? undefined
      const items = await visibleNotes(bookId)
      const book = bookId ? await store.book(bookId) : null
      const markdown = notesToMarkdown(items, { bookTitle: book?.title })
      const stamp = new Date().toISOString().slice(0, 10)
      return json({
        ok: true,
        count: items.length,
        filename: `${book ? book.title : '灯下'}-笔记-${stamp}.md`,
        markdown,
      })
    }
    if (method === 'GET' && route === '/api/shelf/export') {
      const shelf = (await store.books()).map((book) => ({ ...book })).sort((left, right) => (right.lastOpenedAt || right.addedAt) - (left.lastOpenedAt || left.addedAt))
      const stamp = new Date().toISOString().slice(0, 10)
      return json({ ok: true, filename: `灯下书单-${stamp}.md`, markdown: shelfToMarkdown(shelf) })
    }

    // ---- 笔记 ---------------------------------------------------------------
    if (route === '/api/notes' && method === 'GET') {
      const bookId = url.searchParams.get('bookId') ?? undefined
      const items = await visibleNotes(bookId, url.searchParams.get('copies') === 'all')
      return json({ ok: true, notes: items })
    }
    if (route === '/api/notes' && method === 'POST') {
      const body = await readBody(request)
      if (!body.bookId) return fail('BADREQ', '缺少 bookId。', 400)
      if (String(body.quote ?? '').trim() === '' && String(body.note ?? '').trim() === '') {
        return fail('BADREQ', '引文和笔记都是空的。', 400)
      }
      const book = await store.book(String(body.bookId))
      if (!book) return fail('NOTFOUND', '书籍不存在。', 404)
      // 章节名缺了就补上：导出和笔记列表都要靠它定位。
      let chapterTitle = String(body.chapterTitle ?? '').trim()
      const chapterIndex = Number(body.chapterIndex) || 0
      const loaded = await store.readBook(String(body.bookId))
      const chapter = loaded?.chapters?.[chapterIndex]
      if (body.chapterUid != null && String(body.chapterUid) !== String(chapter?.chapterId)) {
        return fail('STALE', '章节目录已变化，请重新打开本书后再保存。')
      }
      if (!chapter) return fail('NOTFOUND', '章节不存在。', 404)
      if (!chapterTitle) chapterTitle = chapter.title
      let paragraphIndex = Number.isInteger(body.paragraphIndex) ? body.paragraphIndex : undefined
      if (book.source === 'fanqie' && body.mode === 'thought' && paragraphIndex == null && Array.isArray(chapter.blocks)) {
        const found = chapter.blocks.findIndex(block =>
          String(block?.x || '').includes(String(body.quote || '')) || String(body.quote || '').includes(String(block?.x || '')))
        if (found >= 0) paragraphIndex = found
      }
      if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
      const visibility = body.visibility ?? 'local'
      if (visibility !== 'local' && !(book.owner && (
        (visibility === 'public' && book.source === 'fanqie' && body.mode === 'thought') ||
        (visibility === 'cloud' && book.source === 'weread' && ['highlight', 'thought'].includes(body.mode))
      ))) return fail('BADREQ', '当前账号或笔记类型不支持此同步方式。')
      let resolvedRange = body.range
      let coordBasis
      if (book.source === 'weread' && visibility === 'cloud' && chapter.coordSource && String(body.quote ?? '').trim() !== '') {
        const located = locateWereadRange(chapter.coordSource, String(body.quote ?? ''), {
          hintOffset: Number.isFinite(Number(body.offset)) ? Number(body.offset) : undefined,
          contextBefore: body.contextBefore,
          contextAfter: body.contextAfter,
          isHtml: chapter.chapterFormat !== 'txt',
        })
        if (located.ok) {
          resolvedRange = located.range
          coordBasis = 'weread_raw'
        } else {
          resolvedRange = ''
        }
      }
      const note = await notes.add({
        ...body,
        range: resolvedRange,
        ...(coordBasis ? { coordBasis } : {}),
        owner: book.owner || '', visibility,
        ...(paragraphIndex != null ? { paragraphIndex } : {}),
        chapterUid: chapter.chapterId,
        font: chapter.font,
        chapterIndex,
        chapterTitle,
        bookTitle: book?.title ?? '',
      })
      const merged = note.chapterUid != null && note.range &&
        (await visibleNotes(book.id)).find(item => item.localCopy === note.id)
      return json({ ok: true, note: merged || note })
    }
    const reply = /^\/api\/notes\/(nt_[a-f0-9]+)\/replies$/.exec(route)
    if (reply && method === 'POST') {
      const body = await readBody(request)
      const book = await store.book(String(body.bookId ?? ''))
      const value = String(body.text ?? '').trim()
      if (!book || book.source !== 'fanqie' || !value || value.length > 2000) return fail('BADREQ', '请检查段评和回复内容。')
      if (body.scope != null && body.scope !== book.scope) return fail('ACCOUNT', '账号已切换，请重新打开本书。')
      const visibility = body.visibility === 'public' && book.owner ? 'public' : 'local'
      const note = await notes.reply(book.id, reply[1], value, body.replyTo, visibility, book.owner || '')
      if (!note) return fail('NOTFOUND', '未找到本机段评。', 404)
      return json({ok:true,note})
    }
    const noteMatch = /^\/api\/notes\/([A-Za-z0-9_]+)$/.exec(route)
    if (noteMatch && method === 'DELETE') {
      const id = noteMatch[1]
      const visible = new Set((await store.books()).map(item => item.id))
      const note = (await visibleNotes(undefined, true)).find(item => item.id === id && visible.has(item.bookId))
      if (!note) return fail('NOTFOUND', '没有这条笔记。', 404)
      const book = await store.book(note.bookId)
      if (!book || (book.source === 'fanqie' && note.owner != null && note.owner !== book.owner)) return fail('ACCOUNT', '账号已切换。')
      const record = await store.providerRecord(book.source)
      let pendingCloudDelete = false
      if (book?.source === 'weread' && record?.owner) {
        if (note.origin) {
          const remoteId = String(note.remoteId || note.reviewId || '')
          if (remoteId) {
            await ledger.addTombstone('weread', record.owner, note.id, {
              bookId: book.id, sourceBookId: book.sourceId, remoteId, kind: note.mode,
              chapterUid: note.chapterUid, range: note.range || '', noteId: note.id,
            })
            pendingCloudDelete = true
          }
        } else {
          const row = await ledger.note('weread', record.owner, note.id)
          const remoteId = String(row?.remoteId || note.remoteId || note.reviewId || '')
          if (remoteId) {
            await ledger.addTombstone('weread', record.owner, note.id, {
              bookId: book.id, sourceBookId: book.sourceId, remoteId, kind: note.mode,
              chapterUid: note.chapterUid, range: row?.range || note.range || '', noteId: note.id,
            })
            pendingCloudDelete = true
          }
        }
      }
      const removed = await notes.remove(id, visible, { allowCloud: !!note.origin, owner: note.owner, bookId: note.bookId })
      if (!removed) return fail('NOTFOUND', '没有这条笔记。', 404)
      if (note.origin === 'weread' && note.localCopy) {
        await notes.remove(note.localCopy, visible)
        if (record?.owner) await ledger.patchNote('weread', record.owner, note.localCopy, () => null)
      }
      if (note.origin !== 'weread' && book?.source === 'weread' && record?.owner) {
        await ledger.patchNote('weread', record.owner, id, () => null)
      }
      return json({ ok: true, pendingCloudDelete })
    }

    // ---- 划词 AI ------------------------------------------------------------
    if (method === 'POST' && route === '/api/ai/ask') {
      const body = await readBody(request)
      // 界面只带 bookId，书名在这里补齐，提示词里才有上下文。
      let bookTitle = String(body.bookTitle ?? '').trim()
      if (bookTitle === '' && body.bookId) {
        const book = await store.book(String(body.bookId))
        bookTitle = book?.title ?? ''
      }
      let chapterTitle = String(body.contextTitle ?? body.chapterTitle ?? '')
      if (chapterTitle === '' && body.bookId !== undefined) {
        const loaded = await store.readBook(String(body.bookId))
        const index = Number(body.chapterIndex)
        if (Number.isFinite(index)) chapterTitle = loaded?.chapters?.[index]?.title ?? ''
      }
      const input = {text:body.text,mode:body.mode,bookTitle,chapterTitle,chapterIndex:body.chapterIndex}
      const loaded = body.bookId ? await store.readBook(String(body.bookId)) : null
      if(body.bookId && (!loaded || loaded.book.scope!==body.scope)) return fail('ACCOUNT','书架或账号已切换。')
      const result = loaded ? await desk.cached(loaded.book,loaded.chapters,input,true) : await ai.ask(input)
      return json({ ok: true, ...result })
    }

    // ---- 单本书 -------------------------------------------------------------
    const bookMatch = /^\/api\/book\/([A-Za-z0-9_]+)(\/chapter\/(\d+))?(\/finished)?$/.exec(route)
    if (bookMatch) {
      const id = bookMatch[1]
      if (bookMatch[4] && method === 'POST') {
        const body = await readBody(request)
        const book = await store.setFinished(id, body.finished === true, body.scope)
        if (book === null) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
        return json({ ok: true, book })
      }
      if (bookMatch[2] && method === 'GET') {
        const index = Number(bookMatch[3])
        const loaded = await store.readBook(id)
        if (loaded === null) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
        const { book, chapters } = loaded
        let chapter = chapters[index]
        if (!chapter) return fail('NOTFOUND', `没有第 ${index + 1} 章。`, 404)

        if (chapter.blocks === null) {
          if (book.source === 'local') {
            chapter = { ...chapter, blocks: [] }
          } else {
            const provider = providers[book.source]
            if (!provider) throw new ProviderError('UPSTREAM', `不认识来源：${book.source}`)
            const fetched = await provider.chapter({ book, chapter })
            if (!await store.book(id)) return fail('ACCOUNT', '账号已切换。')
            chapter = (await store.patchChapter(id, index, fetched.blocks, fetched.title, { preview: fetched.preview, font: fetched.font, chapterId: chapter.chapterId, coordSource: fetched.coordSource, chapterFormat: fetched.chapterFormat, chapterIdx: fetched.chapterIdx })) ?? {
              ...chapter,
              blocks: fetched.blocks,
            }
          }
        }
        const bookNotes = await visibleNotes(id)
        if (!await store.book(id)) return fail('ACCOUNT', '账号已切换。')
        return json({
          ok: true,
          book: summaryOf(book),
          chapter: {
            index,
            title: chapter.title,
            blocks: chapter.blocks ?? [],
            chars: chapter.chars ?? 0,
            locked: chapter.locked === true,
            chapterUid: chapter.chapterId,
            preview: chapter.preview,
            font: chapter.font,
          },
          prev: index > 0 ? index - 1 : null,
          next: index + 1 < chapters.length ? index + 1 : null,
          total: chapters.length,
          notes: bookNotes.filter((note) => note.chapterIndex === index),
        })
      }
      if (method === 'GET') {
        let loaded = await store.readBook(id)
        if (loaded === null) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
        if (url.searchParams.get('preview') === '1') {
          return json({ ok: true, toc: tocOf(loaded.book, loaded.chapters) })
        }
        let tocError = null
        const online = loaded.book.source !== 'local'
        const needsToc = loaded.chapters.length === 0
        // 旧目录里可能残留「封面」或重复标题（早期同步留下的），顺手洗一遍。
        const needsClean =
          loaded.book.source === 'weread' &&
          !needsToc &&
          (new Set(['封面', '版权信息', '扉页', '插页', '目录']).has(String(loaded.chapters[0]?.title ?? '').trim()) ||
            loaded.chapters.some((chapter, index) => index > 0 && String(chapter.title) === String(loaded.chapters[index - 1].title)))
        const checkSerial = loaded.book.source === 'fanqie' &&
          Date.now() - (loaded.book.tocUpdatedAt ?? 0) > 60 * 60 * 1000
        if (online && (needsToc || needsClean || loaded.book.tocStale || checkSerial)) {
          // 同步只存了书目：第一次打开时补目录，别让用户看到一本空书。
          try {
            await ensureToc(loaded.book)
            loaded = await store.readBook(id)
          } catch (error) {
            tocError = error?.message ?? String(error)
          }
        }
        const book = loaded && await store.touch(id)
        if (!book) return fail('ACCOUNT', '账号已切换。')
        return json({
          ok: true,
          book,
          toc: tocOf(loaded.book, loaded.chapters),
          chaptersReady: loaded.chapters.filter((chapter) => Array.isArray(chapter.blocks)).length,
          tocError,
        })
      }
      if (method === 'DELETE') {
        const target = await store.book(id)
        const owner = target?.source === 'fanqie' ? target.owner : undefined
        const removed = await store.deleteBook(id, url.searchParams.get('scope') ?? target?.scope)
        if (!removed) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
        await notes.removeBook(id, owner)
        if (target) await desk.remove(target)
        return json({ ok: true })
      }
    }

    if (method === 'POST' && route === '/api/progress') {
      const body = await readBody(request)
      const book = await store.updateProgress({
        bookId: String(body.bookId ?? ''),
        chapterIndex: body.chapterIndex,
        chapterUid: body.chapterUid,
        scope: body.scope,
        anchor: body.anchor,
        percent: body.percent,
        seconds: body.seconds,
      })
      if (book === null) return fail('NOTFOUND', '这本书已经不在书库里了（可能被书架同步移除）。', 404)
      // Local-first: persist the transaction snapshot before any network work.
      // No remote call happens in this request; the reader can sync explicitly.
      await syncEngine.afterLocalProgress(book.id)
      const latest = await store.book(book.id)
      if (latest?.scope !== book.scope) return fail('ACCOUNT', '账号已切换。')
      return json({ ok: true, book: latest ? summaryOf(latest) : book })
    }

    // ---- Fanqie paragraph comments (cloud) ----------------------------------
    if (route === '/api/provider/fanqie/comments' && (method === 'GET' || method === 'POST')) {
      const input = method === 'GET' ? Object.fromEntries(url.searchParams) : await readBody(request)
      const localBookId = String(input.bookId ?? '')
      const book = await store.book(localBookId)
      if (!book || book.source !== 'fanqie') return fail('NOTFOUND', '本机书架中没有这本番茄小说。', 404)
      const loaded = await store.readBook(book.id)
      const chapterIndex = Math.max(0, Number(input.chapterIndex) || 0)
      const chapter = loaded?.chapters?.[chapterIndex]
      const chapterId = String(input.chapterId || chapter?.chapterId || '')
      if (!chapterId) return fail('BADREQ', '缺少章节。', 400)
      if (method === 'GET') {
        const result = await providers.fanqie.comments({
          bookId: book.sourceId, chapterId,
          paragraphIndex: Math.max(0, Number(input.paragraph ?? input.paragraphIndex) || 0),
          cursor: String(input.cursor ?? ''), sort: Number(input.sort) || 1, count: Math.min(50, Math.max(1, Number(input.count) || 20)),
        })
        return json({ ok: true, ...result })
      }
      const paragraphIndex = Math.max(0, Number(input.paragraphIndex) || 0)
      const paragraphContent = String(input.paragraphContent ?? chapter?.blocks?.[paragraphIndex]?.x ?? chapter?.blocks?.[paragraphIndex] ?? '')
      const comment = await providers.fanqie.addComment({
        bookId: book.sourceId, chapterId, paragraphIndex, paragraphContent, text: input.text,
      })
      return json({ ok: true, comment })
    }
    const fanqieRepliesMatch = /^\/api\/provider\/fanqie\/comments\/([A-Za-z0-9_-]+)\/replies$/.exec(route)
    if (fanqieRepliesMatch && (method === 'GET' || method === 'POST')) {
      const commentId = fanqieRepliesMatch[1]
      if (method === 'GET') {
        const result = await providers.fanqie.replies({
          commentId, cursor: url.searchParams.get('cursor') ?? '', count: Math.min(50, Math.max(1, Number(url.searchParams.get('count')) || 20)),
        })
        return json({ ok: true, ...result })
      }
      const input = await readBody(request)
      const book = await store.book(String(input.bookId ?? ''))
      if (!book || book.source !== 'fanqie') return fail('NOTFOUND', '本机书架中没有这本番茄小说。', 404)
      const loaded = await store.readBook(book.id)
      const chapterIndex = Math.max(0, Number(input.chapterIndex) || 0)
      const chapter = loaded?.chapters?.[chapterIndex]
      const paragraphIndex = Math.max(0, Number(input.paragraphIndex) || 0)
      const reply = await providers.fanqie.replyComment({
        bookId: book.sourceId, chapterId: String(input.chapterId || chapter?.chapterId || ''), paragraphIndex,
        paragraphContent: String(input.paragraphContent ?? chapter?.blocks?.[paragraphIndex]?.x ?? ''), text: input.text,
        commentId, replyToUserId: String(input.replyToUserId ?? ''), replyToReplyId: input.replyToReplyId ? String(input.replyToReplyId) : null,
      })
      return json({ ok: true, reply })
    }

    // ---- GitHub 书库 -------------------------------------------------------
    const githubMatch = /^\/api\/discover\/github\/(repos|files|grab|token)$/.exec(route)
    if (githubMatch) {
      const action = githubMatch[1]
      await ensureGithubDefaults()
      const config = await store.githubConfig()

      if (action === 'repos') {
        if (method === 'GET') return json({ ok: true, repos: repoViews(config.repos), hasToken: config.token !== '' })
        if (method === 'POST') {
          const body = await readBody(request)
          const parsed = github.parseSpec(body.spec)
          const normalized = github.specOf(parsed)
          // 加之前先确认仓库与路径真的能列（一次请求，失败就不入库）
          const listed = await github.listFiles({ ...parsed, token: config.token })
          if (listed.files.length === 0) {
            throw new ProviderError('FORMAT', '这个仓库（或这个子目录）里没有 PDF / EPUB / TXT / MD。')
          }
          const saved = await store.patchGithub({ repos: [...config.repos, normalized] })
          return json({ ok: true, repos: repoViews(saved.repos), hasToken: saved.token !== '', files: listed.files.length })
        }
        if (method === 'DELETE') {
          const spec = (url.searchParams.get('spec') ?? '').trim()
          const saved = await store.patchGithub({ repos: config.repos.filter((item) => item !== spec) })
          return json({ ok: true, repos: repoViews(saved.repos), hasToken: saved.token !== '' })
        }
      }

      if (action === 'files' && method === 'GET') {
        const repoSpec = url.searchParams.get('repo') ?? ''
        const subPath = url.searchParams.get('path') ?? ''
        const parsed = github.parseSpec(subPath ? `${repoSpec}#${subPath}` : repoSpec)
        const listed = await github.listFiles({ ...parsed, token: config.token })
        return json({ ok: true, spec: github.specOf(parsed), ...listed })
      }

      if (action === 'grab' && method === 'POST') {
        const body = await readBody(request)
        const parsed = github.parseSpec(String(body.spec ?? body.repo ?? ''))
        const filePath = String(body.path ?? '').trim()
        if (filePath === '') return fail('BADREQ', '缺少文件路径。', 400)
        const listed = await github.listFiles({ ...parsed, token: config.token })
        const file = listed.files.find((item) => item.path === filePath)
        if (!file) return fail('NOTFOUND', '这个文件不在仓库里（或超过 120MB）。', 404)
        const buffer = await github.download({
          owner: parsed.owner,
          repo: parsed.repo,
          branch: listed.branch,
          path: filePath,
          token: config.token,
        })
        const imported = await importBuffer(buffer, file.name, {
          source: 'local',
          sourceId: `github:${parsed.owner}/${parsed.repo}:${filePath}`,
          sourceFile: `https://github.com/${parsed.owner}/${parsed.repo}/blob/${listed.branch}/${filePath}`,
        })
        const loaded = await store.readBook(imported.book.id)
        return json({ ok: true, book: imported.book, toc: tocOf(imported.book, loaded?.chapters ?? []) })
      }

      if (action === 'token') {
        if (method === 'GET') return json({ ok: true, hasToken: config.token !== '' })
        if (method === 'POST') {
          const body = await readBody(request)
          const saved = await store.patchGithub({ token: String(body.token ?? '') })
          return json({ ok: true, hasToken: saved.token !== '' })
        }
      }

      return fail('NOTFOUND', '不支持的 GitHub 请求。', 404)
    }

    // ---- 来源 ---------------------------------------------------------------
    const providerMatch = /^\/api\/provider\/(weread|fanqie)(\/([a-z-]+))?$/.exec(route)
    if (providerMatch) {
      const providerId = providerMatch[1]
      const provider = providers[providerId]
      const action = providerMatch[3] ?? ''
      if (!provider) return fail('NOTFOUND', '未知来源。', 404)

      if (providerId === 'fanqie' && action === 'updates' && method === 'POST') {
        const { bookId } = await readBody(request)
        const book = await store.book(String(bookId))
        if (book?.source !== 'fanqie') return fail('NOTFOUND', '本机书架中没有这本番茄小说。', 404)
        const before = new Set(book.chapterIds || [])
        const { chapters } = await ensureToc(book)
        const added = chapters.filter(ch => !before.has(ch.chapterId)).length
        return json({ ok: true, added, latest: chapters.at(-1)?.title, total: chapters.length })
      }

      if (providerId === 'fanqie' && ['shelf-add', 'shelf-remove'].includes(action) && method === 'POST') {
        const body = await readBody(request)
        const generation = provider.generation
        const adding = action === 'shelf-add'
        const raw = String(body.bookId ?? '').trim()
        const local = (await store.books()).find(item => item.source === 'fanqie' &&
          (item.id === raw || String(item.sourceId) === raw))
        if (body.scope != null && (!local || local.scope !== body.scope)) return fail('ACCOUNT', '账号已切换，请刷新书架。')
        const sourceId = String(local?.sourceId ?? raw)
        if (!/^[1-9]\d*$/.test(sourceId)) return fail('BADREQ', '番茄书号无效。')
        const record = await store.providerRecord(providerId)
        const checkAccount = async () => {
          const current = await store.providerRecord(providerId)
          if (!record.owner || record.owner !== current.owner || generation !== provider.generation)
            throw new ProviderError('ACCOUNT', '账号已切换，请刷新书架。')
        }
        await checkAccount()
        if (adding) await provider.addToShelf(sourceId, record)
        else await provider.removeFromShelf(sourceId, record)
        await checkAccount()
        const synced = await syncShelf(providerId)
        await checkAccount()
        const present = synced.shelf.some(item => String(item.sourceId) === sourceId)
        if (present !== adding) return fail('UNCONFIRMED', '番茄书架暂未确认变更，请稍后刷新书架。')
        const saved = (await store.books()).find(item => item.source === 'fanqie' && String(item.sourceId) === sourceId)
        await checkAccount()
        return json({ ok: true, confirmed: true, book: saved ? summaryOf(saved) : null, ...synced })
      }

      if (action === 'login' && method === 'POST') {
        const body = await readBody(request)
        const result = await provider.login({ cookie: String(body.cookie ?? ''), apiKey: String(body.apiKey ?? '') })
        qrSessions.clear()
        const savedCookie = String(body.cookie ?? '').trim()
        const state = await store.patchProvider(providerId, {
          owner: result.owner || accountId(parseCookie(savedCookie).get('wr_vid'), providerId) || crypto.randomUUID(),
          cookie: savedCookie,
          apiKey: String(body.apiKey ?? '').trim(),
          sessionValid: true,
          account: result.account ?? '',
          userId: result.userId ?? '',
          error: null,
          lastSyncAt: Date.now(),
          refreshToken: providerId === 'weread' && /wr_rt=/.test(savedCookie),
        })
        return json({ ok: true, provider: state, shelfCount: result.shelfCount ?? 0 })
      }

      if (action === 'logout' && method === 'POST') {
        desk.disconnect(providerId)
        provider.reset()
        qrSessions.clear()
        const state = await store.patchProvider(providerId, {
          owner: '', readingKey: '', cookie: '', apiKey: '', account: '', error: null, sessionValid: null, refreshToken: false, lastSyncAt: 0,
          userId: '',
        })
        return json({ ok: true, provider: state })
      }

      if (action === 'sync' && method === 'POST') {
        const result = await syncShelf(providerId)
        return json({ ok: true, ...result })
      }

      if (action === 'status' && method === 'GET') {
        if (typeof provider.check !== 'function') return json({ ok: true, valid: null })
        const generation = provider.generation
        let result
        try {
          result = await provider.check()
        } catch (error) {
          result = { valid: false, code: error?.code, reason: error?.message ?? String(error) }
        }
        // 网络超时无法证明账号已失效。旧连接的探活结果也不能覆盖新账号。
        if (generation !== provider.generation || (result.valid === false && result.code !== 'AUTH')) {
          return json({ ok: true, valid: null, reason: result.reason ?? '' })
        }
        const state = await store.patchProvider(providerId, {
          sessionValid: result.valid !== false,
          error: result.valid === false ? result.reason ?? '登录已失效' : null,
        })
        return json({ ok: true, valid: result.valid !== false, reason: result.reason ?? '', provider: state })
      }

      // ---- 扫码登录（微信读书 / 番茄小说）--------------------------------
      if (action === 'qr-start' && method === 'POST') {
        for (const [key, entry] of qrSessions) {
          if (Date.now() - entry.startedAt > 6 * 60 * 1000) qrSessions.delete(key)
        }
        qrSessions.clear()
        if (providerId === 'fanqie') {
          const started = await provider.startQr()
          const display = qrDisplay(started.qrcode)
          const entry = { providerId: 'fanqie', status: 'waiting', startedAt: Date.now(), provider: null, error: null, added: 0 }
          qrSessions.set(started.token, entry)
          const pollMs = Math.max(10, Number(config.qrPollMs ?? 2000) || 0)
          ;(async () => {
            const active = () => qrSessions.get(started.token) === entry && (entry.status === 'waiting' || entry.status === 'scanned')
            while (active() && Date.now() < started.expiresAt) {
              await new Promise(resolve => setTimeout(resolve, pollMs))
              if (!active()) return
              let poll
              try { poll = await provider.pollQr(started.token) } catch { continue }
              if (!active()) return
              if (poll.status === 'scanned') {
                entry.status = 'scanned'
                continue
              }
              if (poll.status === 'expired' || poll.status === 'cancelled') {
                entry.status = 'error'
                entry.error = poll.status === 'cancelled' ? '已取消番茄登录。' : '番茄登录二维码已过期，请换一张。'
                return
              }
              if (poll.status !== 'confirmed') continue
              try {
                const done = await provider.completeQr(poll.redirectUrl, poll.sessionKey)
                if (qrSessions.get(started.token) !== entry) return
                provider.reset()
                entry.provider = await store.patchProvider('fanqie', {
                  owner: done.owner, cookie: done.cookie, account: done.name || '番茄账号', userId: done.userId || '',
                  apiKey: '', sessionValid: true, error: null, lastSyncAt: 0, refreshToken: false,
                })
                entry.status = 'syncing'
                try {
                  const synced = await syncShelf('fanqie')
                  if (qrSessions.get(started.token) !== entry) return
                  entry.provider = synced.provider
                  entry.added = synced.added
                  entry.updated = synced.updated
                  entry.status = 'done'
                } catch {
                  if (qrSessions.get(started.token) !== entry) return
                  entry.provider = store.providerState('fanqie')
                  entry.shelfFailed = true
                  entry.status = 'done'
                }
              } catch (error) {
                entry.status = 'error'
                entry.error = error?.message ?? String(error)
              }
              return
            }
            if (active()) {
              entry.status = 'error'
              entry.error = '番茄登录二维码已过期，请换一张。'
            }
          })().catch((error) => { entry.status = 'error'; entry.error = error?.message ?? String(error) })
          return json({ ok: true, uid: started.token, ...display, expiresAt: started.expiresAt })
        }
        let started
        try {
          started = await startQrLogin(undefined)
        } catch (error) {
          throw new ProviderError('NET', `拿不到微信读书登录二维码：${error?.message ?? String(error)}`)
        }
        const entry = { providerId: 'weread', status: 'waiting', startedAt: Date.now(), provider: null, error: null, added: 0 }
        qrSessions.set(started.uid, entry)
        completeQrLogin(started.uid, AbortSignal.timeout(240_000))
          .then(async (result) => {
            if (qrSessions.get(started.uid) !== entry) return
            provider.reset()
            const vid = result.vid === undefined || result.vid === null ? '' : String(result.vid)
            entry.provider = await store.patchProvider('weread', {
              owner: accountId(vid || parseCookie(result.cookie).get('wr_vid')) || crypto.randomUUID(),
              cookie: result.cookie,
              sessionValid: true,
              apiKey: '',
              account: vid === '' ? '已连接' : `账号 ${vid.slice(0, 6)}…`,
              error: null,
              lastSyncAt: 0,
              refreshToken: /wr_rt=/.test(result.cookie),
            })
            // 扫完先把「已登录」告诉界面，再去拉书架：70 多本要几秒，别让人干等。
            if (qrSessions.get(started.uid) !== entry) return
            entry.status = 'authed'
            try {
              entry.status = 'syncing'
              const synced = await syncShelf('weread')
              entry.provider = synced.provider
              entry.added = synced.added
              entry.updated = synced.updated
              entry.status = 'done'
            } catch (error) {
              if (qrSessions.get(started.uid) !== entry) return
              entry.provider = store.providerState('weread')
              entry.shelfFailed = true
              entry.status = 'done'
            }
          })
          .catch((error) => {
            if (entry.status === 'authed' || entry.status === 'syncing') {
              entry.error = error?.message ?? String(error)
              entry.status = 'authed'
            } else {
              entry.status = 'error'
              entry.error = error?.message ?? String(error)
            }
          })
        return json({ ok: true, uid: started.uid, qrSvg: started.qrSvg, expiresAt: started.expiresAt })
      }

      if (action === 'qr-status' && method === 'GET') {
        const uid = url.searchParams.get('uid') ?? ''
        const entry = qrSessions.get(uid)
        if (!entry || (entry.providerId && entry.providerId !== providerId)) return json({ ok: true, status: 'expired' })
        if (entry.status === 'done') {
          qrSessions.delete(uid)
          return json({ ok: true, status: 'done', provider: entry.provider, added: entry.added,
            updated: entry.updated ?? 0, shelfFailed: !!entry.shelfFailed })
        }
        if (entry.status === 'authed' || entry.status === 'syncing') {
          return json({ ok: true, status: 'syncing', provider: entry.provider, added: entry.added })
        }
        if (entry.status === 'scanned') {
          return json({ ok: true, status: 'scanned' })
        }
        if (entry.status === 'error') {
          qrSessions.delete(uid)
          return json({ ok: false, status: 'error', code: entry.code || 'AUTH', error: entry.error })
        }
        return json({ ok: true, status: 'waiting' })
      }

      if (action === 'toc' && method === 'GET') {
        const bookId = url.searchParams.get('bookId') ?? ''
        if (bookId === '') return fail('BADREQ', '缺少 bookId。', 400)
        const toc = await provider.toc({ bookId })
        return json({ ok: true, ...toc })
      }

      if (action === 'open' && method === 'POST') {
        const body = await readBody(request)
        const raw = String(body.bookId ?? '').trim()
        const bookId = raw
        if (bookId === '') return fail('BADREQ', '缺少 bookId 或链接。', 400)
        const owner = (await store.providerRecord(providerId))?.owner
        const toc = await provider.toc({ bookId })
        const cleaned = providerId === 'fanqie' ? toc.chapters : normalizeOnlineToc(toc.chapters)
        const book = await store.putBook({
          title: toc.title || body.title || bookId,
          author: toc.author || body.author || '',
          cover: toc.cover ?? (providerId === 'fanqie' ? null : body.cover ?? null),
          source: providerId,
          owner,
          sourceId: providerId === 'fanqie' ? toc.bookId : String(bookId),
          format: 'online',
          chapters: cleaned.map((chapter) => ({
            title: chapter.title,
            chapterId: chapter.chapterId,
            locked: chapter.locked === true,
            blocks: null,
          })),
        })
        const loaded = await store.readBook(book.id)
        return json({ ok: true, book, toc: tocOf(book, loaded?.chapters ?? []) })
      }

      if (action === 'search' && method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').trim()
        if (query === '') return fail('BADREQ', '缺少关键词。', 400)
        if (typeof provider.search !== 'function') {
          return fail('UNSUPPORTED', '这个来源暂不支持站内搜索。', 400)
        }
        const results = await provider.search(query)
        return json({ ok: true, results })
      }

      // 广场按书源分别缓存公开推荐，互不覆盖。
      if (action === 'browse' && method === 'GET') {
        if (typeof provider.browse !== 'function') return fail('UNSUPPORTED', '这个来源没有书城。', 400)
        const cache = browseCache[providerId]
        if (cache && Date.now() - cache.at < 30 * 60 * 1000) {
          return json({ ok: true, books: cache.books, cached: true })
        }
        const books = await provider.browse()
        browseCache[providerId] = { at: Date.now(), books }
        return json({ ok: true, books })
      }

      // 图书广场：微信读书书城的搜索（页面内嵌 JSON，不需要 API Key）
      if (action === 'store' && method === 'GET') {
        const query = (url.searchParams.get('q') ?? '').trim()
        if (query === '') return fail('BADREQ', '缺少关键词。', 400)
        if (typeof provider.search !== 'function') return fail('UNSUPPORTED', '这个来源没有书城。', 400)
        const results = await provider.search(query)
        return json({ ok: true, query, results })
      }

      return fail('NOTFOUND', `来源接口不存在：${providerId}/${action}`, 404)
    }

    // 诊断：宿主是不是 Electron、能不能开登录窗口。给「扫码/一键登录」用。
    if (method === 'GET' && route === '/api/diag') {
      let electron = null
      try {
        const mod = await import('electron')
        const face = mod && typeof mod.default === 'object' && mod.default !== null ? mod.default : mod
        electron = {
          browserWindow: typeof face.BrowserWindow === 'function',
          session: typeof face.session === 'object',
          viaDefault: face !== mod,
          keys: Object.keys(face).slice(0, 12),
        }
      } catch (error) {
        electron = { error: String(error?.message ?? error) }
      }
      return json({
        ok: true,
        versions: { electron: process.versions.electron ?? null, node: process.versions.node },
        electron,
      })
    }

    if (method === 'GET' && route === '/api/version') {
      const current = await currentVersion()
      const probe = await probeLatestVersion()
      const latest = probe.latest
      return json({
        ok: true,
        current,
        latest: latest || null,
        updateAvailable: latest === '' ? false : compareVersions(latest, current) > 0,
        profile: process.env.DSH_PROFILE ?? null,
        checkedAt: probe.at,
        error: probe.error,
      })
    }

    if (method === 'GET' && route === '/api/health') {
      return json({ ok: true, at: Date.now(), random: crypto.randomBytes(4).toString('hex') })
    }

    return fail('NOTFOUND', `没有这个接口：${method} ${route}`, 404)
  }

  return {
    storageDir: store.storageDir,
    close:desk.close,
    handle,
  }
}
