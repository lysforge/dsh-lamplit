/**
 * WeRead Web write adapter (cookie-authenticated).
 *
 * The Web reader signs its progress report and annotation writes differently
 * from the read-only Agent Gateway. This module is an independent JavaScript
 * implementation of that wire contract; it never fabricates reading time
 * (progress reports always carry rt=0).
 */
import crypto from 'node:crypto'
import { ProviderError, BROWSER_UA } from '../http.js'

const BASE = 'https://weread.qq.com'
const READER_TOKEN = '3c5c8717f3daf09iop3423zafeqoi'
const READ_PREFIX = 'https://weread.qq.com/web/reader/'

const md5 = value => crypto.createHash('md5').update(String(value)).digest('hex')
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex')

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

export function appId(userAgent = BROWSER_UA) {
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
  bookId, chapterUid, chapterIndex = 0, chapterOffset = 0, progress = 0, elapsed = 0, summary = '',
  context = {}, now = Date.now(), nonce = Math.floor(Math.random() * 1000), app = BROWSER_UA,
}) {
  const nowSec = Math.floor(now / 1000)
  const ts = nowSec * 1000 + (nonce % 1000)
  const token = context.token || READER_TOKEN
  const fields = {
    appId: appId(app),
    b: obfuscate(bookId),
    c: obfuscate(chapterUid == null ? 0 : chapterUid),
    ci: Number(chapterIndex) || 0,
    co: Math.max(0, Math.round(Number(chapterOffset) || 0)),
    sm: String(summary || '').slice(0, 20),
    pr: Math.max(0, Math.min(100, Math.floor(Number(progress) || 0))),
    // Progress sync is not a reading-time report. Never invent elapsed time.
    rt: Math.max(0, Math.round(Number(elapsed) || 0)),
    ts,
    rn: nonce % 1000,
    sg: sha256(String(ts) + String(nonce % 1000) + token),
    ct: nowSec,
    ps: context.psvts || '',
    pc: context.pclts || obfuscate(nowSec),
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
  if (code === -2011 || code === -2012 || code === -2013) return true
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

export class WereadWriteClient {
  constructor({ getCookie, onCookieRefresh, timeoutMs = 20000 }) {
    this.getCookie = getCookie
    this.onCookieRefresh = onCookieRefresh
    this.timeoutMs = timeoutMs
    this.versions = new Map()
  }

  async raw(path, { method = 'GET', body, accept = 'application/json, text/plain, */*', referer = BASE + '/', contentType } = {}) {
    const headers = {
      accept,
      origin: BASE,
      referer,
      'user-agent': BROWSER_UA,
      'cache-control': 'no-cache, no-store, max-age=0',
      pragma: 'no-cache',
    }
    const cookie = this.getCookie?.() || ''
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
      if (!response.ok) throw new ProviderError('UPSTREAM', `微信读书返回 HTTP ${response.status}。`)
      return { response, text, payload: null }
    }
    let payload = {}
    if (text.trim()) {
      try { payload = JSON.parse(text) } catch { throw new ProviderError('UPSTREAM', '微信读书返回了无法解析的数据。') }
    }
    if (authError(payload)) throw new ProviderError('AUTH', '微信读书登录已失效，请重新扫码。')
    return { response, text, payload }
  }

  async readerContext(bookId, chapterUid) {
    const path = '/web/reader/' + obfuscate(bookId) + (chapterUid != null ? 'k' + obfuscate(chapterUid) : '')
    const { text } = await this.raw(path, { accept: 'text/html,application/xhtml+xml', referer: BASE + '/' })
    if (/登录|扫码|session expired/i.test(text) && !text.includes('__INITIAL_STATE__') && !text.includes('psvts')) {
      throw new ProviderError('AUTH', '微信读书登录已失效，请重新扫码。')
    }
    const pick = (name) => {
      const match = new RegExp('"' + name + '"\\s*:\\s*"([^"]+)"').exec(text) || new RegExp('"' + name + '"\\s*:\\s*(\\d+)').exec(text)
      return match?.[1] || ''
    }
    return {
      psvts: pick('psvts'),
      pclts: pick('pclts'),
      token: pick('token'),
      bookVersion: positiveVersion(new RegExp('"bookVersion"\\s*:\\s*(\\d+)').exec(text)?.[1]),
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
    const { payload } = await this.raw('/web/book/getProgress?bookId=' + encodeURIComponent(bookId))
    return payload
  }

  async readBookmarks(bookId) {
    const { payload } = await this.raw('/web/book/bookmarklist?bookId=' + encodeURIComponent(bookId))
    return payload
  }

  async writeProgress({ book, snapshot }) {
    const context = await this.readerContext(book.sourceId, snapshot.chapterUid)
    if (!context.psvts) throw new ProviderError('SYNC', '微信读书未返回阅读上下文，已保留本地位置。')
    const payload = buildReadPayload({
      bookId: book.sourceId,
      chapterUid: snapshot.chapterUid,
      chapterIndex: snapshot.chapterIndex,
      chapterOffset: snapshot.chapterOffset,
      progress: snapshot.wholePercent,
      elapsed: 0,
      summary: (await this.#chapterTitle(book, snapshot)) || '',
      context,
    })
    const { payload: result } = await this.raw('/web/book/read', {
      method: 'POST', body: payload, referer: context.url, contentType: 'application/json;charset=UTF-8',
    })
    const code = errorCode(result)
    if (code != null && code !== 0) return { accepted: false, error: result?.errmsg || result?.errMsg || `错误 ${code}` }
    const accepted = result?.succ === true || Number(result?.succ) === 1
    return { accepted, uncertain: !accepted, raw: result }
  }

  async #chapterTitle(book, snapshot) {
    // Only for the optional short progress summary; callers may omit it.
    return ''
  }

  async writeAnnotation({ note, book, chapter, chapterIndex }) {
    const bookId = String(book.sourceId)
    const chapterUid = String(note.chapterUid ?? chapter.chapterId ?? '')
    const version = await this.bookVersion(bookId, chapterUid)
    const range = String(note.range || '')
    const [start, end] = range.split('-').map(Number)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ProviderError('BADREQ', '划线的云端范围无效，仅保存在本机。')
    const common = {
      bookId,
      chapterUid: /^\d+$/.test(chapterUid) ? Number(chapterUid) : chapterUid,
      chapterIdx: Number(chapterIndex) || 0,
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
      body = { ...common, type: 1, style: 1, colorStyle: 0, markText: Buffer.from(text, 'utf8').toString('base64') }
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
    if (code != null && code !== 0) throw new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
    if (payload?.succ === false) throw new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || '云端拒绝了这次批注写入。'))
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
      if (code != null && code !== 0) throw new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
      return { removed: true }
    }
    const version = positiveVersion(row.bookVersion) || await this.bookVersion(cloudBookId, row.chapterUid)
    const { payload } = await this.raw('/web/review/delete', {
      method: 'POST',
      body: { reviewId: String(row.remoteId), bookId: cloudBookId, chapterUid: String(row.chapterUid || ''), range: String(row.range || ''), bookVersion: version },
      referer: contextUrl(cloudBookId, row.chapterUid),
    })
    const code = errorCode(payload)
    if (code != null && code !== 0) throw new ProviderError('SYNC', String(payload?.errmsg || payload?.errMsg || `错误 ${code}`))
    return { removed: true }
  }
}

function contextUrl(bookId, chapterUid) {
  return READ_PREFIX + obfuscate(bookId) + (chapterUid != null ? 'k' + obfuscate(chapterUid) : '')
}
