/**
 * 微信读书来源：用你自己账号的 Cookie，读你自己的书架、目录与正文。
 *
 * 网络层复用 vendored 的 dsh-weread 实现（MIT，见 lib/vendor/weread/NOTICE）。
 * 这里只做三件事：凭据校验、书架/目录归一化、章节正文落成 blocks。
 */
import { readingPosition, readingNotes, readingSync } from './reading-sync.js'
import { decodeContentShards, makeContentParams, readerUrlFor } from '../vendor/weread/crypto.js'
import { WereadReaderError, WereadWebReader, htmlToParagraphs, textToParagraphs } from '../vendor/weread/reader.js'
import { WereadWebApi } from '../vendor/weread/web.js'
import { WereadWriteClient } from './weread-write.js'
import { parseWereadRange, resolveWereadRange, stripBom } from './weread-coord.js'
import { ProviderError, parseCookie } from '../http.js'

const TIMEOUT_MS = 25000

/**
 * 共享一个客户端实例 + 一份「活」的 cookie。
 *
 * 为什么不能每次调用都新建：微读每次响应都会轮换 wr_skey，而并行的请求
 * （广场一次抓 7 个分类页、同步书架）如果各自拿的是旧快照，就会互相把对方
 * 打进「登录超时」。所以全局只留一份 jar，Set-Cookie 就地合并。
 */
function createSession({ initialCookie, persistCookie }) {
  let jar = String(initialCookie ?? '')
  let persistTimer = null
  let client = null

  const schedulePersist = () => {
    if (typeof persistCookie !== 'function') return
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      Promise.resolve(persistCookie(jar)).catch(() => {})
    }, 500)
  }

  const onCookieRefresh = (setCookies) => {
    const next = mergeSetCookies(jar, setCookies)
    if (next !== jar) {
      jar = next
      schedulePersist()
    }
  }

  const options = {
    getCookie: () => jar,
    getTimeoutMs: () => TIMEOUT_MS,
    onCookieRefresh,
  }

  const web = new WereadWebApi(options)
  const reader = new WereadWebReader(options)
  const write = new WereadWriteClient(options)

  return {
    get cookie() {
      return jar
    },
    set cookie(value) {
      jar = String(value ?? '')
      schedulePersist()
    },
    web,
    reader,
    write,
  }
}

/** 把 Set-Cookie 里的新值并回原有的 cookie 串（微信读书会轮换 wr_skey）。 */
function mergeSetCookies(cookie, setCookies) {
  const jar = new Map()
  for (const part of String(cookie).split(';')) {
    const index = part.indexOf('=')
    if (index > 0) jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
  }
  for (const raw of Array.isArray(setCookies) ? setCookies : []) {
    const [pair] = String(raw).split(';')
    const index = pair.indexOf('=')
    if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
  }
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
}

function translateError(error) {
  if (error instanceof ProviderError) return error
  const code = error?.code ?? ''
  const message = error?.message ?? String(error)
  if (code === 'weread/session-expired' || code === 'weread/no-session' || code === 'weread/bad-cookie') {
    return new ProviderError('AUTH', '微信读书登录已失效，请重新复制 Cookie。', { code })
  }
  if (code.startsWith?.('weread/')) return new ProviderError('UPSTREAM', message, { code })
  return new ProviderError('NET', message, { code })
}

function paragraphsToBlocks(paragraphs) {
  const blocks = []
  for (const paragraph of Array.isArray(paragraphs) ? paragraphs : []) {
    const text = String(paragraph ?? '').trim()
    if (text === '') continue
    blocks.push({ t: 'p', x: text })
  }
  return blocks
}

export function createWereadProvider({ readRecord, persistCookie }) {
  let generation = 0
  let shared = null
  let loading = null
  let lastRenewAt = 0
  let renewInFlight = null
  const bestBookmarksCache = new Map()

  function reset() {
    generation += 1
    shared = null
    loading = null
    lastRenewAt = 0
    renewInFlight = null
    bestBookmarksCache.clear()
  }

  function resolveChapterSpan(chapter, range) {
    if (!chapter?.coordSource || !range) return { text: '', charOffset: null }
    const resolved = resolveWereadRange(chapter.coordSource, range, chapter.chapterFormat !== 'txt')
    if (!resolved.ok) return { text: '', charOffset: null }
    return {
      text: String(resolved.text || '').trim(),
      charOffset: resolved.charOffset >= 0 ? resolved.charOffset : null,
    }
  }

  function resolveChapterQuote(chapter, range) {
    return resolveChapterSpan(chapter, range).text
  }

  function chapterIndexMap(chapters) {
    const map = new Map()
    if (!Array.isArray(chapters)) return map
    chapters.forEach((ch, idx) => {
      if (ch?.chapterId != null) map.set(String(ch.chapterId), { index: idx, title: String(ch.title || '') })
    })
    return map
  }

  async function loadBestBookmarks(bookId) {
    const key = String(bookId)
    const cached = bestBookmarksCache.get(key)
    if (cached && cached.generation === generation && Date.now() - cached.at < 5 * 60 * 1000) {
      return cached.items
    }
    const ver = generation
    const items = await withFreshSession(({ write }) => write.readBestBookmarks(key), { proactive: false })
    if (generation === ver) bestBookmarksCache.set(key, { generation: ver, at: Date.now(), items })
    return items
  }

  async function collectChapterHighlights(book, chapter) {
    const chapterUid = String(chapter?.chapterId ?? '')
    let best = []
    let underlines = []
    let bestErr = null
    let underlineErr = null
    try {
      best = await loadBestBookmarks(book.sourceId)
    } catch (error) {
      const translated = translateError(error)
      if (translated.code === 'AUTH') throw translated
      bestErr = translated
    }
    try {
      underlines = await withFreshSession(({ write }) => write.readUnderlines(book.sourceId, chapterUid), { proactive: false })
    } catch (error) {
      const translated = translateError(error)
      if (translated.code === 'AUTH') throw translated
      underlineErr = translated
    }
    if (bestErr && underlineErr) throw underlineErr
    const byKey = new Map()
    const merge = (entry) => {
      const range = String(entry.range || '').trim()
      const span = range ? resolveChapterSpan(chapter, range) : { text: '', charOffset: null }
      const quote = String(entry.quote || '').trim() || span.text
      const key = range || quote
      if (!key) return
      const existing = byKey.get(key)
      if (existing) {
        if (!existing.quote && quote) existing.quote = quote
        if (!existing.range && range) existing.range = range
        if (existing.charOffset == null && span.charOffset != null) existing.charOffset = span.charOffset
        if ((Number(entry.count) || 0) > existing.count) existing.count = Number(entry.count) || 0
      } else {
        byKey.set(key, { quote, range, charOffset: span.charOffset, count: Number(entry.count) || 0 })
      }
    }
    for (const item of best) {
      if (String(item.chapterUid) === chapterUid) merge(item)
    }
    for (const item of underlines) merge(item)
    return [...byKey.values()].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      const pa = parseWereadRange(a.range)?.start ?? Number.MAX_SAFE_INTEGER
      const pb = parseWereadRange(b.range)?.start ?? Number.MAX_SAFE_INTEGER
      return pa - pb
    })
  }

  function newSession(initialCookie) {
    const current = createSession({
      initialCookie,
      persistCookie: (value) => {
        if (shared === current) return persistCookie?.(value)
      },
    })
    return current
  }

  /** 全局唯一的会话：cookie 只有一份，客户端只建一次。 */
  async function activeSession() {
    if (shared && shared.cookie !== '') return shared
    if (loading) return loading
    const version = generation
    loading = (async () => {
      const record = await readRecord()
      if (generation !== version) throw new ProviderError('AUTH', '连接已切换。')
      const cookie = String(record?.cookie ?? '').trim()
      if (cookie === '') throw new ProviderError('AUTH', '还没有连接微信读书：在来源卡片里粘贴浏览器 Cookie。')
      shared = newSession(cookie)
      return shared
    })().finally(() => {
      if (generation === version) loading = null
    })
    return loading
  }

  /** 会话过期（-2012/-2013）时给一次自动续期的机会。并发调用共享同一次续期。 */
  async function renew(reader) {
    if (renewInFlight) return renewInFlight
    const version = generation
    lastRenewAt = Date.now()
    renewInFlight = (async () => {
    try {
      return await reader.renew()
    } catch (error) {
      if (String(error?.code ?? '').includes('-2013')) {
        throw new ProviderError(
          'AUTH',
          'Cookie 里没有 wr_rt（刷新令牌），没法自动续期。请在浏览器打开 weread.qq.com 后复制**完整** Cookie 重新连接。',
          { code: 'weread/missing-refresh-token' },
        )
      }
      return false
    }
    })().finally(() => {
      if (generation === version) renewInFlight = null
    })
    return renewInFlight
  }

  /** 每 20 分钟主动续期一次；鉴权过期时给一次续期重试。 */
  async function withFreshSession(run, { proactive = true } = {}) {
    const active = await activeSession()
    const { reader, web, write } = active
    if (proactive && /wr_rt=/.test(active.cookie) && Date.now() - lastRenewAt > 20 * 60 * 1000) {
      await renew(reader)
    }
    try {
      return await run({ cookie: active.cookie, reader, web, write })
    } catch (error) {
      const code = String(error?.code ?? '')
      if (code === 'weread/session-expired' || code === 'weread/no-catalog' || code === 'AUTH') {
        const renewed = await renew(reader)
        if (renewed) return await run({ cookie: active.cookie, reader, web, write })
      }
      throw error
    }
  }

  async function session() {
    const active = await activeSession()
    return { cookie: active.cookie, web: active.web, reader: active.reader, write: active.write }
  }

  return {
    reset,
    get generation() { return generation },
    id: 'weread',
    label: '微信读书',

    /** @param {{cookie: string}} input */
    async login({ cookie }) {
      const raw = String(cookie ?? '').trim()
      if (raw === '') throw new ProviderError('BADREQ', 'Cookie 是空的。')
      const pairs = parseCookie(raw)
      if (!pairs.has('wr_skey') && !pairs.has('wr_vid')) {
        throw new ProviderError('AUTH', '这段 Cookie 里没有 wr_vid / wr_skey，像是复制错了位置。')
      }
      const version = generation
      const clients = newSession(raw)
      let books = []
      try {
        const payload = await clients.web.shelf()
        books = Array.isArray(payload?.books) ? payload.books : []
      } catch (error) {
        throw translateError(error)
      }
      if (generation !== version) throw new ProviderError('AUTH', '连接已切换。')
      reset()
      shared = clients
      const vid = pairs.get('wr_vid') ?? ''
      return {
        account: vid === '' ? '已连接' : `账号 ${vid.slice(0, 6)}${vid.length > 6 ? '…' : ''}`,
        shelfCount: books.length,
      }
    },

    async reading(book, chapters) {
      const version = generation
      const result = {}
      try {
        result.remote = readingPosition(book.sourceId, await withFreshSession(({ web }) => web.progress(book.sourceId), { proactive: false }))
      } catch {
        result.progressFailed = true
      }
      if (generation !== version) throw new ProviderError('AUTH', '连接已切换。')
      try {
        result.notes = readingNotes(book, chapters, await withFreshSession(({ web }) => web.bookmarks(book.sourceId), { proactive: false }))
      } catch (error) {
        result.marksFailed = true
        const code = translateError(error).code
        result.marksIssue = code === 'AUTH' ? 'auth' : code === 'SYNC' ? 'incomplete' : 'unavailable'
      }
      if (generation !== version) throw new ProviderError('AUTH', '连接已切换。')
      if (!result.remote && !result.notes) throw new ProviderError('SYNC', '暂时无法读取进度和划线，请检查登录状态。已保留上次记录。')
      return result
    },

    /** Canonical cloud position used by the sync engine. */
    async readCloudProgress({ book }) {
      let payload
      try {
        payload = await withFreshSession(({ write }) => write.readProgress(book.sourceId), { proactive: false })
        // A book that has never been opened in WeRead has no position yet.
        // Treat that as 'no remote record', not as corrupt upstream data.
        if (!payload?.book || payload.book.progress == null) return null
        const value = readingPosition(book.sourceId, payload)
        return {
          chapterUid: value.chapterUid > 0 ? String(value.chapterUid) : '',
          chapterOffset: value.chapterOffset,
          wholePercent: value.percent,
          updatedAt: value.updatedAt,
          readingTime: value.readingTime,
          source: 'weread',
        }
      } catch (error) {
        throw translateError(error)
      }
    },

    async writeCloudProgress({ book, snapshot, chapter }) {
      try {
        return await withFreshSession(({ write }) => write.writeProgress({ book, snapshot, chapter }), { proactive: false })
      } catch (error) {
        throw translateError(error)
      }
    },

    /** Raw cloud rows used to avoid duplicate uploads and reconcile lost replies. */
    async readCloudAnnotations({ book, chapters, record }) {
      const rows = []
      try {
        const marks = await withFreshSession(({ web }) => web.bookmarks(book.sourceId), { proactive: false })
        for (const mark of Array.isArray(marks?.updated) ? marks.updated : []) {
          if (mark?.type != null && Number(mark.type) !== 1) continue
          rows.push({
            origin: 'weread', mode: 'highlight', remoteId: String(mark.bookmarkId || ''),
            chapterUid: String(mark.chapterUid ?? ''), range: String(mark.range || ''),
            quote: String(mark.markText || ''), note: '',
          })
        }
      } catch (error) {
        throw translateError(error)
      }
      let webThoughtsLoaded = false
      try {
        const reviews = await withFreshSession(({ write }) => write.readReviews(book.sourceId), { proactive: false })
        for (const review of reviews) {
          rows.push({
            origin: 'weread', mode: 'thought', remoteId: String(review.reviewId || ''),
            chapterUid: String(review.chapterUid ?? ''), range: String(review.range || ''),
            quote: String(review.abstract || ''), note: String(review.content || ''),
          })
        }
        webThoughtsLoaded = reviews.length > 0
      } catch (error) {
        if (translateError(error).code === 'AUTH') throw translateError(error)
      }
      if (!webThoughtsLoaded && record?.readingKey) {
        try {
          const personal = await readingSync(record.readingKey).personal(book, chapters)
          for (const note of personal.notes || []) {
            if (note.mode !== 'thought') continue
            rows.push({
              origin: 'weread', mode: 'thought', remoteId: String(note.reviewId || ''),
              chapterUid: String(note.chapterUid ?? ''), range: String(note.range || ''),
              quote: String(note.quote || ''), note: String(note.note || ''),
            })
          }
        } catch {
          // Fallback read key is optional when web reviews already ran or are unavailable.
        }
      }
      return rows
    },

    async writeAnnotation(input) {
      try {
        return await withFreshSession(({ write }) => write.writeAnnotation(input), { proactive: false })
      } catch (error) {
        throw translateError(error)
      }
    },

    async deleteAnnotation(input) {
      try {
        return await withFreshSession(({ write }) => write.deleteAnnotation(input), { proactive: false })
      } catch (error) {
        throw translateError(error)
      }
    },

    async popular({ book, chapter, chapters = [] }) {
      const list = await collectChapterHighlights(book, chapter)
      const items = list
        .filter((item) => item.quote)
        .map(({ quote, range, charOffset, count }) => ({
          quote,
          range,
          ...(charOffset != null ? { charOffset } : {}),
          count,
        }))
      let bookItems = []
      if (items.length === 0) {
        try {
          const all = await loadBestBookmarks(book.sourceId)
          const idxMap = chapterIndexMap(chapters)
          bookItems = all
            .filter((item) => item.quote)
            .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
            .slice(0, 30)
            .map((item) => {
              const hit = idxMap.get(String(item.chapterUid))
              return {
                quote: item.quote,
                range: item.range,
                count: Number(item.count) || 0,
                chapterIndex: hit ? hit.index : -1,
                chapter: hit ? hit.title : '',
              }
            })
        } catch (error) {
          if (translateError(error).code === 'AUTH') throw translateError(error)
        }
      }
      return { items, bookItems }
    },

    async chapterThoughts({ book, chapter, chapters = [], range = '' }) {
      const chapterUid = String(chapter?.chapterId ?? '')
      const targetRange = String(range || '').trim()
      if (targetRange) {
        try {
          const res = await withFreshSession(
            ({ write }) => write.readChapterReviews(book.sourceId, chapterUid, [targetRange]),
            { proactive: false },
          )
          const items = res.items.map((item) => ({
            ...item,
            quote: item.quote || resolveChapterQuote(chapter, item.range),
          }))
          return { items, highlights: [] }
        } catch (error) {
          throw translateError(error)
        }
      }

      const rawHighlights = await collectChapterHighlights(book, chapter)
      const ranges = rawHighlights.map((item) => item.range).filter(Boolean).slice(0, 30)
      let byRange = Object.create(null)
      let items = []
      if (ranges.length > 0) {
        try {
          const res = await withFreshSession(
            ({ write }) => write.readChapterReviews(book.sourceId, chapterUid, ranges),
            { proactive: false },
          )
          byRange = res.byRange
          items = res.items
        } catch (error) {
          const translated = translateError(error)
          if (translated.code === 'AUTH') throw translated
        }
      }
      if (items.length === 0) {
        try {
          const top = await withFreshSession(
            ({ write }) => write.readChapterTopReviews(book.sourceId, chapterUid),
            { proactive: false },
          )
          items = top
          for (const entry of top) {
            if (entry.range) {
              if (!byRange[entry.range]) byRange[entry.range] = []
              byRange[entry.range].push(entry)
            }
          }
        } catch (error) {
          const translated = translateError(error)
          if (translated.code === 'AUTH') throw translated
        }
      }
      const highlightByRange = new Map()
      for (const h of rawHighlights) {
        const matched = h.range ? byRange[h.range] || [] : []
        const span = h.range ? resolveChapterSpan(chapter, h.range) : { text: '', charOffset: null }
        const quote = h.quote || matched.find((m) => m.quote)?.quote || span.text
        if (!quote) continue
        const charOffset = h.charOffset ?? span.charOffset
        const entry = {
          quote,
          range: h.range,
          ...(charOffset != null ? { charOffset } : {}),
          count: h.count,
          thoughtCount: matched.length,
        }
        if (h.range) highlightByRange.set(h.range, entry)
        else highlightByRange.set('q:' + quote, entry)
      }
      const normalizedItems = items.map((item) => {
        const span = item.range ? resolveChapterSpan(chapter, item.range) : { text: '', charOffset: null }
        const quote = item.quote || span.text
        if (quote && item.range && !highlightByRange.has(item.range)) {
          const count = (byRange[item.range] || []).length || 1
          highlightByRange.set(item.range, {
            quote,
            range: item.range,
            ...(span.charOffset != null ? { charOffset: span.charOffset } : {}),
            count: 0,
            thoughtCount: count,
          })
        }
        return { ...item, quote }
      })
      let bookItems = []
      if (normalizedItems.length === 0) {
        try {
          const all = await withFreshSession(
            ({ write }) => write.readBookChapterThoughts(book.sourceId, 20),
            { proactive: false },
          )
          const idxMap = chapterIndexMap(chapters)
          bookItems = all.map((item) => {
            const hit = idxMap.get(String(item.chapterUid))
            return {
              ...item,
              chapterIndex: hit ? hit.index : -1,
              chapter: item.chapter || (hit ? hit.title : ''),
            }
          })
        } catch (error) {
          if (translateError(error).code === 'AUTH') throw translateError(error)
        }
      }
      return {
        items: normalizedItems,
        highlights: [...highlightByRange.values()],
        bookItems,
      }
    },

    async reviews({ book, maxIdx = 0, synckey = 0 }) {
      try {
        return await withFreshSession(
          ({ write }) => write.readBookReviews(book.sourceId, maxIdx, synckey),
          { proactive: false },
        )
      } catch (error) {
        throw translateError(error)
      }
    },

    async replies(reviewId) {
      try {
        return await withFreshSession(
          ({ write }) => write.readReviewReplies(reviewId),
          { proactive: false },
        )
      } catch (error) {
        throw translateError(error)
      }
    },

    async shelf() {
      let payload
      try {
        payload = await withFreshSession(({ web }) => web.shelf(), { proactive: false })
      } catch (error) {
        throw translateError(error)
      }
      const books = Array.isArray(payload?.books) ? payload.books : []
      // 云端进度 / 阅读时长：书架响应里既有每本书上的字段，也有独立的 bookProgress 列表。
      const cloud = WereadWebApi.progressIndex(payload)
      return books.map((raw) => {
        const book = WereadWebApi.normalizeBook(raw)
        const progress = cloud.get(book.bookId)
        const percent = book.progress ?? progress?.progress ?? 0
        return {
          sourceId: String(book.bookId),
          title: String(book.title ?? ''),
          author: String(book.author ?? ''),
          cover: typeof book.cover === 'string' ? book.cover : '',
          percent: Number(percent) || 0,
          chapterUid: Number(book.chapterUid ?? progress?.chapterUid ?? 0),
          readingTime: Number(book.readingTime ?? progress?.readingTime ?? 0),
          updatedAt: Number(progress?.updateTime ?? book.readUpdateTime ?? 0),
        }
      })
    },



    /** 轻量探活：只确认会话还能用，不落任何正文。 */
    async check() {
      const { cookie, reader, web } = await session()
      // 扫码登录本身不带 wr_rt（刷新令牌）；此时应直接探测当前 wr_skey 是否仍有效，避免 -2013 误判掉线。
      const hasRt = /(?:^|;\s*)wr_rt=[^;\s]+/.test(cookie)
      if (!hasRt && /wr_vid=/.test(cookie) && /wr_skey=/.test(cookie)) {
        try {
          await web.shelf()
          return { valid: true, reason: '' }
        } catch (error) {
          const translated = translateError(error)
          return { valid: false, reason: translated.message, code: translated.code }
        }
      }
      try {
        const ok = await reader.renew()
        return { valid: ok !== false, reason: '' }
      } catch (error) {
        const code = String(error?.code ?? '')
        if (code.includes('-2013')) {
          try {
            await web.shelf()
            return { valid: true, reason: '' }
          } catch (probeErr) {
            const translated = translateError(probeErr)
            if (translated.code === 'AUTH') {
              return {
                valid: false,
                code: 'AUTH',
                reason: 'Cookie 里没有 wr_rt（刷新令牌）且当前会话已失效，请重新扫码。',
              }
            }
            return { valid: false, reason: translated.message, code: translated.code }
          }
        }
        const translated = translateError(error)
        return { valid: false, reason: translated.message, code: translated.code }
      }
    },

    /** 书城分类页（SSR 里有真实书目），用来给广场一个默认的“看看有什么”。 */
    async browse() {
      // 分类页是公开页面：不依赖登录，也不需要 cookie。
      let html = ''
      try {
        const response = await fetch('https://weread.qq.com/web/category', {
          headers: {
            // 这一页是公开 SSR，带 cookie 反而会触发 skey 轮换、把并行请求打进登录超时
            referer: 'https://weread.qq.com/',
            'user-agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(20000),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        html = await response.text()
      } catch (error) {
        throw new ProviderError('NET', `连不上微信读书书城：${error?.message ?? String(error)}`)
      }
      // 首页只给 115 本，把几个分类页也抓下来，凑成几百本，搜索筛选才有意义。
      const categories = ['100000', '1000000', '1100000', '1200000', '1300000', '1400000']
      const pages = await Promise.all(
        categories.map(async (id) => {
          try {
            const response = await fetch(`https://weread.qq.com/web/category/${id}`, {
              headers: {
                referer: 'https://weread.qq.com/web/category',
                'user-agent':
                  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
                accept: 'text/html,application/xhtml+xml',
              },
              signal: AbortSignal.timeout(20000),
            })
            return response.ok ? await response.text() : ''
          } catch {
            return ''
          }
        }),
      )
      const merged = new Map()
      for (const book of parseCategoryBooks(html)) merged.set(book.bookId, book)
      for (const page of pages) {
        for (const book of parseCategoryBooks(page)) if (!merged.has(book.bookId)) merged.set(book.bookId, book)
      }
      return [...merged.values()]
    },

    /** 从微信读书的搜索页里取出「图书广场」结果（页面把结果以 JSON 内嵌在 HTML 里）。 */
    async search(keyword) {
      const { cookie } = await session()
      const url = `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(keyword)}&count=20`
      let html = ''
      try {
        // 注意：这一页**不能带 Cookie**。带上 cookie 时服务端会返回空壳（bookInfos: []），
        // 不带 cookie 才是服务端渲染好的结果。这是 0.2 里「搜不到」的根因。
        const response = await fetch(url, {
          headers: {
            'user-agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(15000),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        html = await response.text()
      } catch (error) {
        throw new ProviderError('NET', `连不上微信读书书城：${error?.message ?? String(error)}`)
      }
      return parseStoreResults(html)
    },

    /** @param {{bookId: string}} input */
    async toc({ bookId }) {
      let chapters = []
      let web
      try {
        await withFreshSession(async (clients) => {
          web = clients.web
          chapters = await clients.reader.webCatalog(String(bookId))
        })
      } catch (error) {
        throw translateError(error)
      }
      let title = ''
      let author = ''
      try {
        const info = await web.bookInfo(String(bookId))
        title = String(info?.title ?? '')
        author = String(info?.author ?? '')
      } catch {
        // 书名不是必需的：拿不到就用 id。
      }
      return {
        title: title || `微信读书 ${bookId}`,
        author,
        chapters: chapters.map((chapter, index) => ({
          title: chapter.title || `第 ${index + 1} 章`,
          chapterId: String(chapter.chapterUid),
          chapterIdx: Number(chapter.chapterIdx) || (index + 1),
          wordCount: Number(chapter.wordCount) || 0,
        })),
      }
    },

    /** @param {{book: object, chapter: {chapterId: string, title: string}}} input */
    async chapter({ book, chapter }) {
      let payload
      try {
        payload = await withFreshSession(async ({ reader }) => {
          const bookId = String(book.sourceId)
          const chapterUid = Number(chapter.chapterId)
          const state = await reader.readerState(bookId, chapterUid)
          const referer = readerUrlFor(bookId, chapterUid)
          const post = async (endpoint) => {
            const body = makeContentParams({ bookId, chapterUid, psvts: state.psvts, style: false, sc: 1 })
            const response = await reader.request(`https://weread.qq.com${endpoint}`, {
              method: 'POST',
              body,
              referer,
            })
            const text = await response.text()
            if (text.includes('"errCode":-2012') || text.includes('"errCode":-2013') || text.includes('"errCode":-2010')) {
              throw new WereadReaderError('weread/session-expired', '微信读书登录已过期，请重新扫码。')
            }
            if (text === '{}') {
              throw new WereadReaderError(
                'weread/empty-shard',
                `微信读书返回了空分片（${endpoint}）。常见原因是 Cookie 过期、该书不在你的权限内，或章节需要付费。`,
              )
            }
            return text
          }
          let format = reader.formats.get(bookId)
          if (format !== 'txt') {
            const first = await post('/web/book/chapter/e_0')
            if (first.startsWith('{') && first.includes('"bookId"')) {
              format = 'txt'
            } else {
              format = 'epub'
              const [e1, e3] = [await post('/web/book/chapter/e_1'), await post('/web/book/chapter/e_3')]
              const html = decodeContentShards(first, e1, e3)
              reader.formats.set(bookId, format)
              return {
                title: chapter.title ?? state.bookTitle,
                format,
                paragraphs: htmlToParagraphs(html),
                coordSource: stripBom(html),
                chapterIdx: Number(state.currentChapter?.chapterIdx) || chapter.chapterIdx || 0,
              }
            }
          }
          reader.formats.set(bookId, 'txt')
          const t0 = await post('/web/book/chapter/t_0')
          let t1 = ''
          try { t1 = await post('/web/book/chapter/t_1') } catch { /* Short chapters have no second shard. */ }
          const plain = decodeContentShards(t0, t1, '')
          return {
            title: chapter.title ?? state.bookTitle,
            format: 'txt',
            paragraphs: textToParagraphs(plain),
            coordSource: stripBom(plain),
            chapterIdx: Number(state.currentChapter?.chapterIdx) || chapter.chapterIdx || 0,
          }
        })
      } catch (error) {
        throw translateError(error)
      }
      const blocks = paragraphsToBlocks(payload?.paragraphs)
      if (blocks.length === 0) {
        throw new ProviderError('UPSTREAM', '微信读书这一章没有返回正文（可能需要付费或该章为空）。')
      }
      return {
        title: payload?.title || chapter.title,
        blocks,
        coordSource: payload?.coordSource || undefined,
        chapterFormat: payload?.format || undefined,
        chapterIdx: payload?.chapterIdx || undefined,
      }
    },
  }
}

/** 从 `"bookInfos":[...]` 那段内嵌 JSON 里取出书名、作者、封面。 */
function parseStoreResults(html) {
  const marker = '"bookInfos":'
  const start = html.indexOf(marker)
  if (start < 0) return []
  let index = start + marker.length
  if (html[index] !== '[') return []
  let depth = 0
  let end = index
  let inString = false
  let escaped = false
  for (; end < html.length; end += 1) {
    const char = html[end]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) break
    }
  }
  let list
  try {
    list = JSON.parse(html.slice(index, end + 1))
  } catch {
    return []
  }
  const out = []
  for (const entry of Array.isArray(list) ? list : []) {
    const info = entry?.bookInfo ?? entry
    const bookId = String(info?.bookId ?? '')
    if (bookId === '') continue
    out.push({
      bookId,
      title: String(info?.title ?? entry?.title ?? '').trim(),
      author: String(info?.author ?? entry?.author ?? '').trim(),
      cover: String(info?.cover ?? entry?.cover ?? ''),
    })
  }
  return out
}

/** 从分类页里把每个 `"bookInfo":{...}` 抠出来（它们嵌在页面脚本里）。 */
function parseCategoryBooks(html) {
  const text = String(html ?? '')
  const out = new Map()
  const marker = '"bookInfo":{"'
  let index = text.indexOf('"bookInfo":{')
  while (index >= 0) {
    const start = text.indexOf('{', index)
    let depth = 0
    let inString = false
    let escaped = false
    let cursor = start
    for (; cursor < text.length; cursor += 1) {
      const char = text[cursor]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    let parsed = null
    try {
      parsed = JSON.parse(text.slice(start, cursor + 1))
    } catch {
      parsed = null
    }
    const bookId = parsed === null ? '' : String(parsed.bookId ?? '')
    if (bookId !== '' && !out.has(bookId)) {
      out.set(bookId, {
        bookId,
        title: String(parsed.title ?? '').trim(),
        author: String(parsed.author ?? '').trim(),
        cover: String(parsed.cover ?? ''),
        category: String(parsed.category ?? '').trim(),
        words: Number(parsed.wordCount) || 0,
      })
    }
    index = text.indexOf('"bookInfo":{', cursor)
  }
  return [...out.values()].filter((book) => book.title !== '')
}
