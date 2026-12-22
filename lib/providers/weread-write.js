/**
 * WeRead Web write adapter (cookie-authenticated).
 *
 * The Web reader signs its progress report and annotation writes differently
 * from the read-only Agent Gateway. This module is an independent JavaScript
 * implementation of that wire contract; it never fabricates reading time
 * (progress reports always carry rt=0).
 */
import crypto from 'node:crypto'
import { ProviderError } from '../http.js'
import { USER_AGENT, warmWereadOrigin } from '../vendor/weread/reader.js'

const BASE = 'https://weread.qq.com'
const READER_TOKEN = '3c5c8717f3daf09iop3423zafeqoi'
const READ_PREFIX = 'https://weread.qq.com/web/reader/'
const COLOR_STYLE = { amber: 0, rose: 1, blue: 2, mint: 3 }

const md5 = value => crypto.createHash('md5').update(String(value)).digest('hex')
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex')

function optional(value) {
  if (value === null || value === undefined) return ''
  const text = String(value).trim()
  const lower = text.toLowerCase()
  if (!text || text === '0' || lower === 'null' || lower === 'undefined') return ''
  return text
}

function positiveInt(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

export function obfuscate(value) {
  const text = String(value)
  const digest = md5(text)
  const chunks = []
  if (/^\d+$/.test(text)) {
    for (let i = 0; i < text.length; i += 9) chunks.push(BigInt(text.slice(i, i + 9)).toString(16))
    chunks.splice(0, 0, '__numeric__')
  } else {
    chunks.push([...Buffer.from(text, 'utf8')].map(byte => byte.toString(16).padStart(2, '0')).join(''))
  }
  const numeric = chunks[0] === '__numeric__'
  if (numeric) chunks.shift()
  let out = digest.slice(0, 3) + (numeric ? '3' : '4') + '2' + digest.slice(-2)
  chunks.forEach((chunk, index) => {
    out += chunk.length.toString(16).padStart(2, '0') + chunk + (index < chunks.length - 1 ? 'g' : '')
  })
  if (out.length < 20) out += digest.slice(0, 20 - out.length)
  return out + md5(out).slice(0, 3)
}

/** The small 32-bit rolling hash used by WeRead's Web payload signature. */
export function webSign(query) {
  let a = 0x15051505
  let b = 0x15051505
  const text = String(query)
  for (let i = text.length; i > 1; i -= 2) {
    a = (a ^ (text.charCodeAt(i - 1) << ((text.length - i + 1) % 30))) & 0x7fffffff
    b = (b ^ (text.charCodeAt(i - 2) << ((i - 1) % 30))) & 0x7fffffff
  }
  return (a + b).toString(16).toLowerCase()
}

export function appId(userAgent = USER_AGENT) {
  const parts = String(userAgent).trim().split(/\s+/).slice(0, 12)
  const prefix = parts.map(part => String(part.length % 10)).join('')
  let hash = 0
  for (const byte of Buffer.from(String(userAgent), 'utf8')) hash = (Math.imul(131, hash) + byte) & 0x7fffffff
  return 'wb' + prefix + 'h' + hash
}

function scalar(value) {
  if (value === true) return 'true'
  if (value === false) return 'false'
  if (value === null || value === undefined) return 'null'
  return String(value)
}

function encode(value) {
  return encodeURIComponent(scalar(value)).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
}

export function signedQuery(params) {
  const keys = Object.keys(params).filter(key => key !== 's' && params[key] !== undefined && params[key] !== null).sort()
  return keys.map(key => key + '=' + encode(params[key])).join('&')
}

export function buildReadPayload({
  bookId, chapterUid, chapterIdx, chapterIndex = 0, chapterOffset = 0, progress = 0, elapsed = 0, summary = '',
  context = {}, now = Date.now(), nonce = Math.floor(Math.random() * 1000), app = USER_AGENT,
}) {
  const nowSec = Math.floor(now / 1000)
  const rn = ((Number(nonce) || 0) % 1000 + 1000) % 1000
  const ts = nowSec * 1000 + rn
  const token = optional(context.token) || READER_TOKEN
  const ci = positiveInt(chapterIdx) ?? (Number(chapterIndex) || 0)
  const fields = {
    appId: appId(app),
    b: obfuscate(bookId),
    c: obfuscate(chapterUid == null ? 0 : chapterUid),
    ci,
    co: Math.max(0, Math.round(Number(chapterOffset) || 0)),
    sm: String(summary || '').slice(0, 20),
    pr: Math.max(0, Math.min(100, Math.floor(Number(progress) || 0))),
    // Progress sync is not a reading-time report. Never invent elapsed time.
    rt: Math.max(0, Math.round(Number(elapsed) || 0)),
    ts,
    rn,
    sg: sha256(String(ts) + String(rn) + token),
    ct: nowSec,
    ps: optional(context.psvts),
    pc: optional(context.pclts) || obfuscate(nowSec),
  }
  fields.s = webSign(signedQuery(fields))
  return fields
}

function setCookiesOf(response) {
  if (typeof response.headers.getSetCookie === 'function') return response.headers.getSetCookie()
  const single = response.headers.get('set-cookie')
  return single ? [single] : []
}

function errorCode(payload) {
  const code = payload?.errcode ?? payload?.errCode ?? payload?.code ?? payload?.err_code
  const n = Number(code)
  return Number.isFinite(n) ? n : null
}

function authError(payload) {
  const code = errorCode(payload)
  if (code === -2010 || code === -2011 || code === -2012 || code === -2013) return true
  const text = String(payload?.errmsg ?? payload?.errMsg ?? payload?.message ?? '').toLowerCase()
  return text.includes('登录') || text.includes('鉴权') || text.includes('unauthorized')
}

function findDeep(value, keys, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth > 7 || seen.has(value)) return ''
  seen.add(value)
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'object' && String(value[key]) !== '') return String(value[key])
  }
  for (const child of Object.values(value)) {
    const found = findDeep(child, keys, depth + 1, seen)
    if (found) return found
  }
  return ''
}

function positiveVersion(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function findBookVersion(value, bookId, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return 0
  seen.add(value)
  const target = String(bookId)
  const id = String(value.bookId ?? value.book_id ?? '')
  const version = positiveVersion(value.bookVersion ?? value.book_version ?? value.version)
  if ((id === target || (!id && depth === 0)) && version) return version
  for (const key of ['bookInfo', 'book', 'data']) {
    if (value[key] && typeof value[key] === 'object') {
      const child = value[key]
      const childId = String(child.bookId ?? child.book_id ?? target)
      const childVersion = positiveVersion(child.bookVersion ?? child.book_version ?? child.version)
      if (childId === target && childVersion) return childVersion
    }
  }
  for (const child of Object.values(value)) {
    const found = findBookVersion(child, bookId, depth + 1, seen)
    if (found) return found
  }
  return 0
}

function extractInitialState(html) {
  const text = String(html ?? '')
  const marker = text.indexOf('window.__INITIAL_STATE__') >= 0 ? 'window.__INITIAL_STATE__' : '__INITIAL_STATE__'
  const at = text.indexOf(marker)
  if (at < 0) return null
  const start = text.indexOf('{', at + marker.length)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

function findContextObject(value, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return null
  seen.add(value)
  const psvts = optional(value.psvts)
  const pclts = optional(value.pclts)
  const token = optional(value.token)
  if (psvts || pclts || token) {
    return {
      psvts,
      pclts,
      token,
      book: value.bookInfo || value.book || {},
      currentChapter: value.currentChapter || {},
    }
  }
  for (const key of ['reader', 'data', 'state']) {
    if (value[key] && typeof value[key] === 'object') {
      const found = findContextObject(value[key], depth + 1, seen)
      if (found) return found
    }
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') {
      const found = findContextObject(child, depth + 1, seen)
      if (found) return found
    }
  }
  return null
}

export class WereadWriteClient {
  constructor({ getCookie, onCookieRefresh, timeoutMs = 20000 }) {
    this.getCookie = getCookie
    this.onCookieRefresh = onCookieRefresh
    this.timeoutMs = timeoutMs
    this.versions = new Map()
  }

  async raw(path, { method = 'GET', body, accept = 'application/json, text/plain, */*', referer = BASE + '/', contentType } = {}) {
    const cookie = this.getCookie?.() || ''
    if (cookie) await warmWereadOrigin(cookie).catch(() => {})
    const headers = {
      accept,
      origin: BASE,
      referer,
      'user-agent': USER_AGENT,
      'cache-control': 'no-cache, no-store, max-age=0',
      pragma: 'no-cache',
    }
    if (cookie) headers.cookie = cookie
    if (body !== undefined) headers['content-type'] = contentType || 'application/json;charset=UTF-8'
    let response
    try {
      response = await fetch(BASE + path, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        redirect: 'follow',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new ProviderError('NET', error?.name === 'TimeoutError' ? '微信读书请求超时。' : '暂时连不上微信读书，已保留本地记录。')
    }
    const cookies = setCookiesOf(response)
    if (cookies.length && typeof this.onCookieRefresh === 'function') this.onCookieRefresh(cookies)
    const text = await response.text()
    if (response.status === 401 || response.status === 403) throw new ProviderError('AUTH', '微信读书登录已失效，请重新扫码。')
    if (accept.includes('html')) {
      if (!response.ok) {
        const err = new ProviderError('UPSTREAM', `微信读书返回 HTTP ${response.status}。`)
        err.uncertain = false
        throw err
      }
      return { response, text, payload: null }
    }
    let payload = {}
    if (text.trim()) {
      try { payload = JSON.parse(text) } catch {
        if (!response.ok) {
          const err = new ProviderError(response.status === 400 ? 'BADREQ' : 'UPSTREAM', `微信读书返回 HTTP ${response.status}。`)
          err.uncertain = false
          throw err
        }
        throw new ProviderError('UPSTREAM', '微信读书返回了无法解析的数据。')
      }
    }
    if (authError(payload)) throw new ProviderError('AUTH', '微信读书登录已失效，请重新扫码。')
    if (!response.ok) {
      const msg = String(payload?.errmsg || payload?.errMsg || `微信读书返回 HTTP ${response.status}。`)
      const err = new ProviderError(response.status === 400 ? 'BADREQ' : 'UPSTREAM', msg)
      err.uncertain = false
      throw err
    }
    return { response, text, payload }
  }

  async getConfig(referer = BASE + '/') {
    const { payload } = await this.raw('/web/getConfig', { referer })
    return optional(payload?.token ?? payload?.data?.token)
  }

  async readerContext(bookId, chapterUid) {
    const path = '/web/reader/' + obfuscate(bookId) + (chapterUid != null ? 'k' + obfuscate(chapterUid) : '')
    const { text } = await this.raw(path, { accept: 'text/html,application/xhtml+xml', referer: BASE + '/' })
    if (/登录|扫码|session expired/i.test(text) && !text.includes('__INITIAL_STATE__') && !text.includes('psvts')) {
      throw new ProviderError('AUTH', '微信读书登录已失效，请重新扫码。')
    }
    const parsed = extractInitialState(text)
    const ctx = parsed ? findContextObject(parsed) : null
    const pick = (name) => {
      const match = new RegExp('"' + name + '"\\s*:\\s*"([^"]+)"').exec(text) || new RegExp('"' + name + '"\\s*:\\s*(\\d+)').exec(text)
      return optional(match?.[1])
    }
    const psvts = ctx?.psvts || pick('psvts')
    const pclts = ctx?.pclts || pick('pclts')
    // Only regex-scrape token if __INITIAL_STATE__ could not be parsed.
    const token = parsed ? (ctx?.token || '') : pick('token')
    const bookVersion = positiveVersion(ctx?.book?.bookVersion ?? ctx?.book?.version)
      || (parsed ? findBookVersion(parsed, bookId) : 0)
      || positiveVersion(new RegExp('"bookVersion"\\s*:\\s*(\\d+)').exec(text)?.[1])
    const chapterIdx = positiveInt(ctx?.currentChapter?.chapterIdx)
    return {
      psvts,
      pclts,
      token,
      bookVersion,
      chapterIdx,
      url: BASE + path,
    }
  }

  async bookVersion(bookId, chapterUid) {
    const cached = this.versions.get(String(bookId))
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.version
    let version = 0
    try {
      const { payload } = await this.raw('/web/book/info?bookId=' + encodeURIComponent(bookId), { referer: READ_PREFIX + obfuscate(bookId) })
      version = findBookVersion(payload, bookId)
    } catch (error) {
      if (error?.code === 'AUTH') throw error
    }
    if (!version) {
      const context = await this.readerContext(bookId, chapterUid)
      version = context.bookVersion || 0
      if (!version && context.psvts) {
        const state = await this.raw('/web/book/info?bookId=' + encodeURIComponent(bookId), { referer: context.url })
        version = findBookVersion(state.payload, bookId)
      }
    }
    if (!version) throw new ProviderError('SYNC', '没有取得这本书的云端版本号，暂不能安全写入批注。')
    this.versions.set(String(bookId), { version, at: Date.now() })
    return version
  }

  async readProgress(bookId) {
    const bust = `${Date.now()}${Math.floor(Math.random() * 9000 + 1000)}`
    const { payload } = await this.raw('/web/book/getProgress?bookId=' + encodeURIComponent(bookId) + '&_=' + bust, {
      referer: contextUrl(bookId),
    })
    return payload
  }

  async readBookmarks(bookId) {
    const { payload } = await this.raw('/web/book/bookmarklist?bookId=' + encodeURIComponent(bookId), {
      referer: contextUrl(bookId),
    })
    return payload
  }

  async readReviews(bookId) {
    const { payload } = await this.raw('/web/review/list?bookId=' + encodeURIComponent(bookId) + '&listType=11&mine=1&synckey=0', {
      referer: contextUrl(bookId),
    })
    const list = Array.isArray(payload?.reviews) ? payload.reviews : []
    const out = []
    for (const item of list) {
      const review = item?.review && typeof item.review === 'object' ? item.review : item
      if (!review || typeof review !== 'object') continue
      const id = String(review.reviewId ?? item?.reviewId ?? '')
      if (!id) continue
      out.push({
        reviewId: id,
        bookId: String(review.bookId ?? bookId),
        chapterUid: review.chapterUid ?? null,
        chapterName: String(review.chapterName ?? ''),
        range: String(review.range ?? ''),
        abstract: String(review.abstract ?? ''),
        content: String(review.content ?? ''),
        createTime: review.createTime ?? item?.createTime ?? 0,
      })
    }
    return out
  }

  async writeProgress({ book, snapshot, chapter }) {
    const context = await this.readerContext(book.sourceId, snapshot.chapterUid)
    if (!context.psvts) throw new ProviderError('SYNC', '微信读书未返回阅读上下文，已保留本地位置。')
    if (!context.token) {
      try {
        const liveToken = await this.getConfig(context.url)
        if (liveToken) context.token = liveToken
      } catch (error) {
        if (error?.code === 'AUTH') throw error
      }
    }
    const send = async () => {
      const payload = buildReadPayload({
        bookId: book.sourceId,
        chapterUid: snapshot.chapterUid,
        chapterIdx: positiveInt(chapter?.chapterIdx) ?? positiveInt(snapshot.chapterIdx) ?? positiveInt(context.chapterIdx),
        chapterIndex: snapshot.chapterIndex,
        chapterOffset: snapshot.chapterOffset,
        progress: snapshot.wholePercent,
        elapsed: 0,
        summary: chapter?.title || snapshot.summary || '',
        context,
      })
      const { payload: result } = await this.raw('/web/book/read', {
        method: 'POST', body: payload, referer: context.url, contentType: 'application/json;charset=UTF-8',
      })
      return result
    }
    let result = await send()
    let code = errorCode(result)
    if (code === -2054) {
      const refreshed = await this.getConfig(context.url).catch((error) => {
        if (error?.code === 'AUTH') throw error
        return ''
      })
      if (refreshed) {
        context.token = refreshed
        result = await send()
        code = errorCode(result)
      }
    }
    if (code != null && code !== 0) return { accepted: false, error: result?.errmsg || result?.errMsg || `错误 ${code}` }
    const accepted = result?.succ === true || Number(result?.succ) === 1 || result?.synckey != null
    return { accepted, uncertain: !accepted, raw: result }
  }

  async writeAnnotation({ note, book, chapter, chapterIndex }) {
    const bookId = String(book.sourceId)
    const chapterUid = String(note.chapterUid ?? chapter?.chapterId ?? '')
    const version = await this.bookVersion(bookId, chapterUid)
    const range = String(note.range || '')
    const [start, end] = range.split('-').map(Number)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ProviderError('BADREQ', '划线的云端范围无效，仅保存在本机。')
    const chapterIdx = positiveInt(chapter?.chapterIdx) ?? (Number(chapterIndex) || 0)
    const common = {
      bookId,
      chapterUid: /^\d+$/.test(chapterUid) ? Number(chapterUid) : chapterUid,
      chapterIdx,
      bookVersion: version,
      range,
    }
    let path
    let body
    let idKeys
    if (note.mode === 'highlight') {
      const text = String(note.quote || '')
      if (!text.trim()) throw new ProviderError('BADREQ', '划线原文为空。')
      path = '/web/book/addBookmark'
      const colorStyle = COLOR_STYLE[note.color] ?? 0
      body = { ...common, type: 1, style: 1, colorStyle, markText: Buffer.from(text, 'utf8').toString('base64') }
      idKeys = ['bookmarkId', 'bookmarkID']
    } else {
      const content = String(note.note || '').trim()
      if (!content) throw new ProviderError('BADREQ', '想法内容为空。')
      path = '/web/review/add'
      body = { ...common, chapterUid, type: 1, abstract: String(note.quote || ''), content, isPrivate: 1 }
      idKeys = ['reviewId', 'reviewID']
    }
    const referer = contextUrl(bookId, chapterUid)
    const { payload } = await this.raw(path, { method: 'POST', body, referer })
    const code = errorCode(payload)
    if (code != null && code !== 0) {
      const error = new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
      error.uncertain = false
      throw error
    }
    if (payload?.succ === false) {
      const error = new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || '云端拒绝了这次批注写入。'))
      error.uncertain = false
      throw error
    }
    const remoteId = findDeep(payload, idKeys)
    if (!remoteId) {
      const error = new ProviderError('SYNC', '云端未返回批注编号，稍后按云端记录核对。')
      error.uncertain = true
      throw error
    }
    return { remoteId, raw: payload }
  }

  async deleteAnnotation({ row }) {
    const cloudBookId = String(row.sourceBookId || row.bookId)
    if (row.kind === 'highlight') {
      const { payload } = await this.raw('/web/book/removeBookmark', {
        method: 'POST', body: { bookmarkId: String(row.remoteId) }, referer: contextUrl(cloudBookId, row.chapterUid),
      })
      const code = errorCode(payload)
      if (code != null && code !== 0) {
        const error = new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
        error.uncertain = false
        throw error
      }
      return { removed: true }
    }
    const version = positiveVersion(row.bookVersion) || await this.bookVersion(cloudBookId, row.chapterUid)
    const { payload } = await this.raw('/web/review/delete', {
      method: 'POST',
      body: { reviewId: String(row.remoteId), bookId: cloudBookId, chapterUid: String(row.chapterUid || ''), range: String(row.range || ''), bookVersion: version },
      referer: contextUrl(cloudBookId, row.chapterUid),
    })
    const code = errorCode(payload)
    if (code != null && code !== 0) {
      const error = new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
      error.uncertain = false
      throw error
    }
    return { removed: true }
  }

  async readBestBookmarks(bookId) {
    const { payload } = await this.raw('/web/book/bestbookmarks?bookId=' + encodeURIComponent(bookId), {
      referer: contextUrl(bookId),
    })
    checkApiError(payload)
    const rawItems = Array.isArray(payload?.bestBookMarks?.items)
      ? payload.bestBookMarks.items
      : Array.isArray(payload?.items) ? payload.items : []
    const out = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue
      const quote = String(item.markText ?? '').trim()
      const range = String(item.range ?? item.markRange ?? item.bookmarkRange ?? '').trim()
      if (!quote && !range) continue
      out.push({
        bookId: String(item.bookId ?? bookId),
        chapterUid: String(item.chapterUid ?? ''),
        range,
        quote,
        count: Number(item.totalCount ?? item.count ?? 0) || 0,
      })
    }
    return out
  }

  async readUnderlines(bookId, chapterUid) {
    const { payload } = await this.raw(
      '/web/book/underlines?bookId=' + encodeURIComponent(bookId) + '&chapterUid=' + encodeURIComponent(chapterUid),
      { referer: contextUrl(bookId, chapterUid) },
    )
    checkApiError(payload)
    const rawItems = Array.isArray(payload?.underlines)
      ? payload.underlines
      : Array.isArray(payload?.updated)
        ? payload.updated
        : Array.isArray(payload?.bookmarks) ? payload.bookmarks : []
    const out = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue
      const range = String(item.range ?? item.markRange ?? item.bookmarkRange ?? '').trim()
      const quote = String(item.markText ?? item.abstract ?? '').trim()
      if (!range && !quote) continue
      out.push({
        bookId: String(item.bookId ?? bookId),
        chapterUid: String(item.chapterUid ?? chapterUid),
        range,
        quote,
        count: Number(item.totalCount ?? item.count ?? item.number ?? 0) || 0,
      })
    }
    return out
  }

  async readChapterReviews(bookId, chapterUid, ranges = []) {
    const cleanRanges = [...new Set(
      (Array.isArray(ranges) ? ranges : [])
        .map((r) => String(r ?? '').trim())
        .filter((r) => /^\d+-\d+(?:-\d+)*$/.test(r)),
    )].slice(0, 30)
    if (cleanRanges.length === 0) return { byRange: {}, items: [] }
    const uid = /^\d+$/.test(String(chapterUid)) ? Number(chapterUid) : String(chapterUid)
    const { payload } = await this.raw('/web/book/readReviews', {
      method: 'POST',
      body: {
        bookId: String(bookId),
        chapterUid: uid,
        reviews: cleanRanges.map((range) => ({ range, maxIdx: 0, count: 20, synckey: 0 })),
      },
      referer: contextUrl(bookId, chapterUid),
    })
    checkApiError(payload)
    const groups = Array.isArray(payload?.reviews)
      ? payload.reviews
      : Array.isArray(payload?.updated) ? payload.updated : []
    const byRange = Object.create(null)
    const items = []
    const seen = new Set()
    const pushReview = (entry, fallbackRange = '') => {
      const review = unwrapReview(entry)
      if (!review || !review.text) return
      if (!review.range && fallbackRange) review.range = fallbackRange
      const key = review.id || (review.range + '|' + review.author + '|' + review.text)
      if (seen.has(key)) return
      seen.add(key)
      items.push(review)
      if (review.range) {
        if (!byRange[review.range]) byRange[review.range] = []
        byRange[review.range].push(review)
      }
    }
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue
      const list = Array.isArray(group.pageReviews)
        ? group.pageReviews
        : Array.isArray(group.reviews)
          ? group.reviews
          : Array.isArray(group.updated) ? group.updated : null
      if (list) {
        const groupRange = String(group.range ?? '').trim()
        for (const entry of list) pushReview(entry, groupRange)
      } else {
        pushReview(group, '')
      }
    }
    return { byRange, items }
  }

  async readChapterTopReviews(bookId, chapterUid) {
    const { payload } = await this.raw(
      '/web/review/list?bookId=' + encodeURIComponent(bookId)
        + '&listType=8&listMode=2&chapterUid=' + encodeURIComponent(chapterUid) + '&synckey=0',
      { referer: contextUrl(bookId, chapterUid) },
    )
    checkApiError(payload)
    const rows = Array.isArray(payload?.reviews) ? payload.reviews : []
    const out = []
    const seen = new Set()
    for (const row of rows) {
      const review = unwrapReview(row)
      if (!review || !review.text) continue
      const key = review.id || (review.range + '|' + review.author + '|' + review.text)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(review)
    }
    return out
  }

  async readBookChapterThoughts(bookId, count = 20) {
    const { payload } = await this.raw(
      '/web/review/list?bookId=' + encodeURIComponent(bookId)
        + '&listType=8&listMode=2&maxIdx=0&count=' + encodeURIComponent(count) + '&synckey=0',
      { referer: contextUrl(bookId) },
    )
    checkApiError(payload)
    const rows = Array.isArray(payload?.reviews) ? payload.reviews : []
    const out = []
    const seen = new Set()
    for (const row of rows) {
      const review = unwrapReview(row)
      if (!review || !review.text) continue
      const key = review.id || (review.chapterUid + '|' + review.range + '|' + review.author + '|' + review.text)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(review)
    }
    return out
  }

  async readBookReviews(bookId, maxIdx = 0, synckey = 0) {
    const offset = Math.max(0, Number(maxIdx) || 0)
    const count = Math.min(20, Math.max(1, 100 - offset))
    let payload = null
    try {
      const res = await this.raw(
        '/web/review/list/best?bookId=' + encodeURIComponent(bookId)
          + '&synckey=' + encodeURIComponent(synckey ?? 0)
          + '&maxIdx=' + encodeURIComponent(offset)
          + '&count=' + encodeURIComponent(count),
        { referer: detailUrl(bookId) },
      )
      checkApiError(res.payload)
      payload = res.payload
    } catch (error) {
      if (error?.code === 'AUTH') throw error
    }
    let rows = Array.isArray(payload?.reviews) ? payload.reviews : []
    if (rows.length === 0) {
      const res = await this.raw(
        '/web/review/list?bookId=' + encodeURIComponent(bookId)
          + '&listType=8&listMode=2&maxIdx=' + encodeURIComponent(offset)
          + '&count=' + encodeURIComponent(count)
          + '&synckey=' + encodeURIComponent(synckey ?? 0),
        { referer: contextUrl(bookId) },
      )
      checkApiError(res.payload)
      payload = res.payload
      rows = Array.isArray(payload?.reviews) ? payload.reviews : []
    }
    const items = []
    const seen = new Set()
    for (const row of rows) {
      const review = unwrapReview(row)
      if (!review || !review.text) continue
      const key = review.id || (review.author + '|' + review.text)
      if (seen.has(key)) continue
      seen.add(key)
      items.push(review)
    }
    const lastIdx = Number(rows.at(-1)?.idx)
    const total = Number(payload?.reviewsCnt ?? payload?.totalCount ?? 0) || 0
    const rawMore = Number(payload?.reviewsHasMore ?? payload?.hasMore ?? 0)
    const hasMore = rawMore && !(total > 0 && offset + rows.length >= total)
    const next = hasMore && Number.isFinite(lastIdx) && lastIdx > offset && lastIdx < 100
      ? lastIdx
      : (hasMore && rows.length > 0 && offset + rows.length < 100 ? offset + rows.length : null)
    return {
      items,
      next,
      synckey: payload?.synckey ?? 0,
      count: total || items.length,
    }
  }

  async readReviewReplies(reviewId) {
    let items = []
    let primaryErr = null
    try {
      const { payload } = await this.raw(
        '/web/review/commentloadmore?reviewId=' + encodeURIComponent(reviewId)
          + '&commentId=&maxIdx=0&count=50&isExpandAll=0',
        { referer: BASE + '/' },
      )
      checkApiError(payload)
      items = parseReplyRows(payload)
    } catch (error) {
      if (error?.code === 'AUTH') throw error
      primaryErr = error
    }
    if (items.length > 0) return items
    try {
      const { payload } = await this.raw(
        '/web/review/single?reviewId=' + encodeURIComponent(reviewId) + '&commentsCount=20&commentsDirection=0',
        { referer: BASE + '/' },
      )
      checkApiError(payload)
      return parseReplyRows(payload)
    } catch (error) {
      if (error?.code === 'AUTH') throw error
      if (primaryErr) throw primaryErr
      throw error
    }
  }
}

function parseReplyRows(payload) {
  const candidates = [
    payload?.comments?.comments,
    payload?.comments,
    payload?.review?.comments?.comments,
    payload?.review?.comments,
    payload?.data?.comments?.comments,
    payload?.data?.comments,
  ]
  const rows = candidates.find((c) => Array.isArray(c)) || []
  const out = []
  const seen = new Set()
  const pushItem = (raw, parentId = '') => {
    if (!raw || typeof raw !== 'object') return
    const comment = raw.comment && typeof raw.comment === 'object' ? raw.comment : raw
    let text = String(comment.content ?? raw.content ?? '').trim()
    if (!text) return
    const replyTo = pickAuthor(comment.replyUser ?? raw.replyUser)
    if (replyTo && parentId && String(comment.toCommentId ?? '') !== String(parentId)) {
      text = '回复 ' + replyTo + '：' + text
    }
    const author = pickAuthor(comment.author ?? raw.author) || String(comment.authorName ?? raw.authorName ?? '').trim()
    const createdAt = timestamp(comment.createTime ?? raw.createTime)
    const id = String(comment.commentId ?? raw.commentId ?? '')
    const key = id || (author + '|' + text + '|' + createdAt)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ author, text, createdAt })
    const subs = Array.isArray(comment.subComments) ? comment.subComments : Array.isArray(raw.subComments) ? raw.subComments : []
    for (const sub of subs) pushItem(sub, id || parentId)
  }
  for (const row of rows) pushItem(row, '')
  return out
}

function timestamp(value) {
  const n = Number(value) || 0
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

function pickAuthor(author) {
  if (!author || typeof author !== 'object') return ''
  return String(author.name || author.nick || author.nickname || '').trim()
}

function unwrapReview(entry) {
  if (!entry || typeof entry !== 'object') return null
  const outer = entry.review && typeof entry.review === 'object' ? entry.review : entry
  const inner = outer.review && typeof outer.review === 'object' ? outer.review : outer
  const id = String(inner.reviewId ?? outer.reviewId ?? entry.reviewId ?? inner.id ?? outer.id ?? '').trim()
  const rawText = inner.content ?? outer.content ?? entry.content ?? (typeof inner.review === 'string' ? inner.review : '') ?? inner.text ?? ''
  const text = String(rawText).trim()
  const quote = String(
    inner.abstract ?? inner.contextAbstract ?? inner.markText ?? outer.abstract ?? entry.abstract ?? '',
  ).trim()
  const range = String(
    inner.range ?? inner.markRange ?? inner.bookmarkRange ?? outer.range ?? entry.range ?? '',
  ).trim()
  const chapterUid = String(inner.chapterUid ?? outer.chapterUid ?? entry.chapterUid ?? '').trim()
  const chapter = String(inner.chapterName ?? outer.chapterName ?? entry.chapterName ?? '').trim()
  const author = pickAuthor(inner.author ?? outer.author ?? entry.author)
    || String(inner.authorName ?? outer.authorName ?? entry.authorName ?? '').trim()
  const likes = Number(entry.likesCount ?? outer.likesCount ?? inner.likesCount ?? entry.likeCount ?? inner.likeCount ?? 0) || 0
  const commentsCount = Number(entry.commentsCount ?? outer.commentsCount ?? inner.commentsCount ?? 0) || 0
  const createdAt = timestamp(inner.createTime ?? outer.createTime ?? entry.createTime)
  return { id, author, text, quote, chapter, chapterUid, range, likes, commentsCount, createdAt }
}

function checkApiError(payload) {
  const code = errorCode(payload)
  if (code != null && code !== 0) {
    throw new ProviderError('UPSTREAM', String(payload?.errmsg || payload?.errMsg || `微信读书返回错误 ${code}。`))
  }
}

function contextUrl(bookId, chapterUid) {
  return READ_PREFIX + obfuscate(bookId) + (chapterUid != null ? 'k' + obfuscate(chapterUid) : '')
}

function detailUrl(bookId) {
  return BASE + '/web/bookDetail/' + obfuscate(bookId)
}
