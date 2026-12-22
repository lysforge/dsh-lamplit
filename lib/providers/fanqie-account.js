/**
 * Fanqie account adapter.
 *
 * Public catalogue/chapter reading remains in fanqie.js. This module owns the
 * authenticated half: QR login, remote shelf add/remove, saas paragraph
 * progress read/write, and paragraph comments/replies. All signed requests
 * share one persisted pseudo-device; session cookies stay in state.json (0600).
 */
import crypto from 'node:crypto'
import { ProviderError, parseCookie } from '../http.js'
import { accountId } from './reading-sync.js'

const MASK64 = (1n << 64n) - 1n
const AID = 1967n
const LADON_AID = 3019n
const LICENSE_ID = 1611921764n
const SDK_VERSION_STR = 'v04.04.05-ov-android'
const SDK_VERSION = 134744640n
const SIGN_KEY = Buffer.from('ac1adaae95a7af94a5114ab3b3a97dd80050aa0a39314c40528caec95256c28c', 'hex')
const INNER_SALT = Buffer.from([0xf2, 0x81, 0x61, 0x6f])
const SIMON_Z = 0x3dc94c3a046d678bn
const SIGN_HOST = 'api5-normal-sinfonlinec.fqnovel.com'
const WEB_BASE = 'https://fanqienovel.com'
const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const PASSPORT_QS = 'next=https://fanqienovel.com/&aid=2503&app_name=novelapp&version_code=57700&device_platform=web&channel=novel&sdk_version=1.6.1&passport_sdk_version=2.0.0&new_user=0'
const SHELF_QS = 'aid=1967&iid=0&version_code=57700&update_version_code=57700'
const LOGIN_ERR_CODES = new Set([-1, 101108, 101119])
const QUERY_ORDER = ['iid', 'device_id', 'ac', 'channel', 'aid', 'app_name', 'version_code', 'version_name', 'device_platform', 'os', 'ssmix', 'device_type', 'device_brand', 'language', 'os_api', 'os_version', 'manifest_version_code', 'resolution', 'dpi', 'update_version_code', '_rticket', 'host_abi', 'cdid', 'openudid', 'item_ids', 'key_register_ts', 'book_id', 'req_type']

const sm3 = data => crypto.createHash('sm3').update(data).digest()
const md5 = data => crypto.createHash('md5').update(data).digest()
const md5hex = data => md5(data).toString('hex')

function ror64(value, count) {
  const v = value & MASK64
  const n = BigInt(count & 63)
  return n === 0n ? v : ((v >> n) | ((v << (64n - n)) & MASK64)) & MASK64
}
function rol64(value, count) {
  const v = value & MASK64
  const n = BigInt(count & 63)
  return n === 0n ? v : (((v << n) & MASK64) | (v >> (64n - n))) & MASK64
}
const le64 = value => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE(BigInt(value) & MASK64)
  return out
}
function pkcs7(data, block = 16) {
  const pad = block - (data.length % block)
  return Buffer.concat([data, Buffer.alloc(pad, pad)])
}

function aesCbcEncrypt(data, key, iv) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

function buildLadonTable(md5Hex) {
  const buffer = Buffer.alloc(288)
  buffer.write(md5Hex.slice(0, 32), 0, 'ascii')
  const initial = [0, 1, 2, 3].map(index => buffer.readBigUInt64LE(index * 8))
  let previous = initial[0]
  let previous2 = initial[1]
  const queue = [initial[2], initial[3]]
  for (let i = 0; i < 0x22; i += 1) {
    const x9 = previous
    let x8 = (ror64(previous2, 8) + x9) & MASK64
    x8 = (x8 ^ BigInt(i)) & MASK64
    queue.push(x8)
    x8 = (x8 ^ ror64(x9, 61)) & MASK64
    le64(x8).copy(buffer, (i + 1) * 8)
    previous = x8
    previous2 = queue.shift()
  }
  return buffer
}

function ladonBlock(table, block) {
  let data0 = block.readBigUInt64LE(0)
  let data1 = block.readBigUInt64LE(8)
  for (let i = 0; i < 0x22; i += 1) {
    const h = table.readBigUInt64LE(i * 8)
    data1 = (h ^ ((data0 + ror64(data1, 8)) & MASK64)) & MASK64
    data0 = (data1 ^ ror64(data0, 61)) & MASK64
  }
  return Buffer.concat([le64(data0), le64(data1)])
}

export function encryptLadon(khronos, random4 = crypto.randomBytes(4)) {
  const data = Buffer.from(`${khronos}-${LICENSE_ID}-${LADON_AID}`, 'utf8')
  const table = buildLadonTable(md5hex(Buffer.concat([random4, Buffer.from(String(AID), 'utf8')])))
  const padded = pkcs7(data)
  const blocks = []
  for (let offset = 0; offset < padded.length; offset += 16) blocks.push(ladonBlock(table, padded.subarray(offset, offset + 16)))
  return Buffer.concat([random4, ...blocks]).toString('base64')
}

function simonKeys(key32) {
  const keys = new Array(73).fill(0n)
  for (let i = 1; i <= 4; i += 1) keys[i] = key32.readBigUInt64LE((i - 1) * 8)
  for (let i = 5; i <= 72; i += 1) {
    let tmp = (ror64(keys[i - 1], 3) ^ keys[i - 3]) & MASK64
    tmp = (tmp ^ ror64(tmp, 1)) & MASK64
    const bit = (SIMON_Z >> BigInt((i - 5) % 62)) & 1n
    keys[i] = ((~keys[i - 4] & MASK64) ^ tmp ^ bit ^ 3n) & MASK64
  }
  return keys
}
function simonEncrypt(data, key32) {
  const keys = simonKeys(key32)
  const out = []
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16)
    let x = block.readBigUInt64LE(0)
    let y = block.readBigUInt64LE(8)
    for (let i = 1; i <= 72; i += 1) {
      const tmp = y
      const f = (rol64(y, 1) & rol64(y, 8)) & MASK64
      y = (x ^ f ^ rol64(y, 2) ^ keys[i]) & MASK64
      x = tmp
    }
    out.push(le64(x), le64(y))
  }
  return Buffer.concat(out)
}

function varint(value) {
  let v = BigInt(value) & 0xffffffffn
  const out = []
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}
const pbField = (index, wire, payload) => Buffer.concat([varint((BigInt(index) << 3n) | BigInt(wire)), payload])
const pbVarint = (index, value) => pbField(index, 0, varint(value))
const pbBytes = (index, data) => pbField(index, 2, Buffer.concat([varint(data.length), Buffer.from(data)]))
const pbStr = (index, value) => pbBytes(index, Buffer.from(String(value), 'utf8'))
const u32shl = (value, shift) => BigInt((BigInt(value >>> 0) << BigInt(shift)) & 0xffffffffn)

export function encryptArgus(query, timestamp, deviceId, options = {}) {
  const rand = options.rand ?? (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff)
  const bodyHash = sm3(Buffer.alloc(16)).subarray(0, 6)
  const queryHash = sm3(Buffer.from(String(query))).subarray(0, 6)
  const nested = Buffer.concat([
    pbStr(1, options.deviceType || options.device_type || 'P30'),
    pbStr(2, options.osVersion || options.os_version || '12'),
    pbStr(3, 'googleplay'),
    pbVarint(4, 0x48000000),
  ])
  const pb = Buffer.concat([
    pbVarint(1, u32shl(0x20200929, 1)),
    pbVarint(2, 2),
    pbVarint(3, rand),
    pbStr(4, AID.toString()),
    pbStr(5, deviceId),
    pbStr(6, LICENSE_ID.toString()),
    pbStr(7, options.versionName || options.version_name || '7.3.7.33'),
    pbStr(8, SDK_VERSION_STR),
    pbVarint(9, SDK_VERSION),
    pbBytes(10, Buffer.alloc(8)),
    pbVarint(11, 0),
    pbVarint(12, u32shl(timestamp, 1)),
    pbBytes(13, bodyHash),
    pbBytes(14, queryHash),
    pbVarint(20, 738),
    pbBytes(23, nested),
  ])
  const innerKey = sm3(Buffer.concat([SIGN_KEY, INNER_SALT, SIGN_KEY]))
  const encryptedPb = simonEncrypt(pkcs7(pb), innerKey)
  const prefix = Buffer.from([0xf2, 0xf7, 0xfc, 0xff, 0xf2, 0xf7, 0xfc, 0xff])
  const inner = Buffer.concat([prefix, encryptedPb])
  for (let i = 8; i < inner.length; i += 1) inner[i] ^= inner[i % 8]
  inner.reverse()
  const head = Buffer.from('a66ead9f7701d00c18', 'hex')
  const buf = Buffer.concat([head, inner, Buffer.from('ao')])
  const aesKey = md5(SIGN_KEY.subarray(0, 16))
  const aesIv = md5(SIGN_KEY.subarray(16, 32))
  const encrypted = aesCbcEncrypt(buf, aesKey, aesIv)
  return Buffer.concat([Buffer.from([0xf2, 0x81]), encrypted]).toString('base64')
}

export function signHeaders(queryString, deviceId, options = {}) {
  const khronos = options.khronos || Math.floor(Date.now() / 1000)
  return {
    'X-Khronos': String(khronos),
    'X-Ladon': encryptLadon(khronos),
    'X-Helios': encryptLadon(khronos),
    'X-Argus': encryptArgus(queryString, khronos, deviceId, options),
  }
}

function urlEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%2A/g, '*')
    .replace(/%2B/g, '+')
}

export function encodeQuery(params) {
  const seen = new Set()
  const parts = []
  const add = (key, value) => {
    if (value === undefined || value === null || seen.has(key)) return
    seen.add(key)
    let encoded = urlEncode(value)
    if (key === 'item_ids') encoded = encoded.replace(/%2C/g, ',')
    parts.push(urlEncode(key) + '=' + encoded)
  }
  for (const key of QUERY_ORDER) if (Object.hasOwn(params, key)) add(key, params[key])
  for (const [key, value] of Object.entries(params)) add(key, value)
  return parts.join('&')
}

export function buildCommonQuery(device, tsMs) {
  return {
    iid: String(device.install_id), device_id: String(device.device_id), ac: 'wifi', channel: device.channel,
    aid: AID.toString(), app_name: 'novelapp', version_code: device.version_code, version_name: device.version_name,
    device_platform: 'android', os: 'android', ssmix: 'a', device_type: device.device_type,
    device_brand: device.device_brand, language: device.language, os_api: device.os_api, os_version: device.os_version,
    manifest_version_code: device.version_code, resolution: device.resolution, dpi: device.dpi,
    update_version_code: device.version_code, _rticket: String(tsMs), host_abi: device.host_abi,
    cdid: device.cdid, openudid: device.openudid,
  }
}

function unsignedHeaders(device, tsMs) {
  const version = device.version_code
  const rom = String(device.rom_version || '').split('+')[0]
  const ua = `com.dragon.read.oversea.gp/${version} (Linux; U; Android ${device.os_version}; zh_CN; ${device.device_type}; Build/${rom};tt-ok/3.12.13.4-tiktok)`
  return {
    'User-Agent': ua,
    Accept: 'application/json; charset=utf-8,application/x-protobuf',
    'Accept-Encoding': 'identity',
    'sdk-version': '2',
    'passport-sdk-version': '50564',
    lc: '101',
    'x-tt-store-region': 'cn-zj',
    'x-tt-store-region-src': 'did',
    'x-vc-bdturing-sdk-version': '3.7.2.cn',
    'x-xs-from-web': '0',
    'X-Ss-Req-Ticket': String(tsMs),
    'x-reading-request': `${tsMs}-${crypto.randomBytes(4).toString('hex')}`,
    Cookie: `store-region=cn-zj; store-region-src=did; install_id=${device.install_id}`,
  }
}

export async function registerDevice(fetchImpl = globalThis.fetch) {
  const now = Date.now() + crypto.randomInt(0, 1000)
  const cdid = crypto.randomUUID()
  const openudid = crypto.randomBytes(8).toString('hex')
  const clientudid = crypto.randomUUID()
  const device = {
    channel: '43536163a', version_code: '73733', version_name: '7.3.7.33', device_type: 'P30',
    device_brand: 'HUAWEI', language: 'zh', os_api: '31', os_version: '12', resolution: '1280*720',
    dpi: '240', host_abi: 'arm64-v8a', rom_version: 'S643.217451.03386707',
    cdid, openudid, clientudid,
  }
  const qs = `ac=wifi&channel=${device.channel}&aid=1967&app_name=novelapp&version_code=73733&version_name=7.3.7.33&device_platform=android&ssmix=a&device_type=P30&device_brand=HUAWEI&language=zh&os_api=31&os_version=12&openudid=${openudid}&manifest_version_code=73733&resolution=1280*720&dpi=240&update_version_code=73733&_rticket=${now}&cdid=${cdid}`
  const body = {
    magic_tag: 'ss_app_log',
    header: {
      display_name: '番茄小说', update_version_code: 73733, manifest_version_code: 73733, aid: 1967,
      channel: device.channel, package: 'com.dragon.read', app_version: '7.3.7.33', version_code: 73733,
      sdk_version: '3.7.2.cn', os: 'Android', os_version: '12', os_api: 31, device_model: 'P30',
      device_brand: 'HUAWEI', device_manufacturer: 'HUAWEI', cpu_abi: 'arm64-v8a', density_dpi: 240,
      resolution: '1280x720', language: 'zh', timezone: 8, access: 'wifi', not_request_sender: 0,
      rom_version: device.rom_version, cdid, openudid, clientudid, region: 'CN', tz_name: 'Asia/Shanghai',
      tz_offset: 28800, sim_region: 'cn', req_id: crypto.randomUUID(), apk_first_install_time: now - 86400000,
      is_system_app: 0, sdk_flavor: 'china',
    },
    _gen_time: now,
  }
  let response, data
  try {
    response = await fetchImpl('https://log.snssdk.com/service/2/device_register/?' + qs, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': `com.dragon.read/73733 (Linux; U; Android 12; zh_CN; P30; Build/${device.rom_version};tt-ok/3.12.13.4-tiktok)`,
        'Accept-Encoding': 'identity',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    })
    data = await response.json()
  } catch {
    throw new ProviderError('NET', '暂时无法注册番茄阅读设备，请稍后重试。')
  }
  const deviceId = String(data?.device_id_str ?? data?.device_id ?? '')
  const installId = String(data?.install_id_str ?? data?.install_id ?? '')
  if (!response.ok || !deviceId || deviceId === 'undefined' || !installId || installId === 'undefined') {
    throw new ProviderError('UPSTREAM', '番茄设备注册未完成，请稍后重试。')
  }
  return { ...device, device_id: deviceId, install_id: installId }
}

export async function signedCall(device, method, path, { body, extraQuery, cookies, fetchImpl = globalThis.fetch } = {}) {
  const tsMs = Date.now()
  const query = { ...buildCommonQuery(device, tsMs), ...(extraQuery || {}) }
  const qs = encodeQuery(query)
  const headers = unsignedHeaders(device, tsMs)
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json'
  Object.assign(headers, signHeaders(qs, device.device_id, {
    khronos: Math.floor(tsMs / 1000), version_name: device.version_name, device_type: device.device_type, os_version: device.os_version,
  }))
  headers['X-Ss-Req-Ticket'] = String(tsMs)
  if (cookies) {
    const jar = cookies instanceof Map ? cookies : parseCookie(cookies)
    const pairs = []
    for (const [key, value] of jar instanceof Map ? jar.entries() : Object.entries(jar || {})) {
      if (key) pairs.push(`${key}=${value}`)
    }
    if (pairs.length) headers.Cookie += '; ' + pairs.join('; ')
  }
  try {
    return await fetchImpl(`https://${SIGN_HOST}${path}?${qs}`, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    })
  } catch {
    throw new ProviderError('NET', '暂时连不上番茄账号服务，已保留本地记录。')
  }
}

function normalizeTimestamp(value) {
  const n = Number(value) || 0
  if (n > 1e15) return Math.floor(n / 1000)
  if (n > 1e12) return n
  return n * 1000
}

function displayName(info) {
  for (const scope of [info?.data, info]) {
    if (!scope || typeof scope !== 'object') continue
    for (const key of ['user_name', 'name', 'nickname', 'screen_name']) {
      if (typeof scope[key] === 'string' && scope[key].trim()) return scope[key].trim()
    }
  }
  return ''
}

function userIdOf(info) {
  for (const scope of [info?.data, info]) {
    if (!scope || typeof scope !== 'object') continue
    for (const key of ['user_id', 'userid', 'uid', 'id']) {
      if (scope[key] != null && String(scope[key]) && typeof scope[key] !== 'object') return String(scope[key])
    }
  }
  return ''
}

function allowedWebUrl(raw) {
  let url
  try { url = new URL(raw) } catch { throw new ProviderError('UPSTREAM', '番茄登录跳转地址无效。') }
  const host = url.hostname.toLowerCase()
  const ok = url.protocol === 'https:' && [
    'fanqienovel.com', 'fqnovel.com', 'changdunovel.com', 'snssdk.com', 'douyin.com',
    'toutiao.com', 'ixigua.com', 'zijieapi.com', 'bytedance.com', 'bytegoofy.com', 'byteintlapi.com',
  ].some(suffix => host === suffix || host.endsWith('.' + suffix))
  if (!ok) throw new ProviderError('UPSTREAM', '番茄登录跳转到了不受信任的地址。')
  return url
}

function absorbCookies(jar, response) {
  const raw = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean)
  for (const line of raw) {
    const parts = String(line).split(';')
    const pair = parts[0] || ''
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    const attrs = parts.slice(1).join(';').toLowerCase()
    const cleared = !value || /\bmax-age\s*=\s*0\b/.test(attrs) || /\bexpires\s*=\s*thu,\s*01\s+jan\s+1970/.test(attrs)
    if (cleared && jar.get(name)) continue
    if (name && value) jar.set(name, value)
  }
}

function findSessionId(jar) {
  for (const [key, value] of jar.entries()) {
    const lower = String(key).toLowerCase()
    if ((lower === 'sessionid' || lower === 'session_id') && value) return value
  }
  return ''
}

function normalizeComment(comment) {
  const common = comment?.common || comment?.Common || {}
  const content = common.content || {}
  const ui = common.user_info || {}
  const base = ui.base_info || {}
  return {
    id: String(comment?.comment_id ?? comment?.reply_id ?? ''),
    userId: String(base.user_id ?? ui.user_id ?? ''),
    text: String(content.text ?? ''),
    author: String(base.user_name ?? ''),
    avatar: String(base.user_avatar ?? ''),
    likes: Number(comment?.stat?.digg_count) || 0,
    replies: Number(comment?.stat?.reply_count) || 0,
    createdAt: Number(common.create_timestamp) || 0,
    replyTo: String(comment?.reply_to_user_info?.base_info?.user_name ?? ''),
  }
}

// Fanqie may send the same 64-bit ID as either a JSON number or a string.
// Recover the original integer literal before rounding can affect identity.
function parseResponse(text) {
  return JSON.parse(text, (_, value, context) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^\d+$/.test(context.source)
      ? context.source : value)
}

function paragraph(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value))) return null
  return Number(value)
}

function asList(value, required = false) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') {
    for (const key of ['data_list', 'list', 'items', 'book_list', 'book_shelf_info']) {
      if (Array.isArray(value[key])) return value[key]
    }
  }
  if (required) throw new ProviderError('SYNC', '番茄返回的数据不完整，已保留本机记录。')
  return []
}

export function createFanqieAccount({ readRecord, patchRecord }) {
  let generation = 0
  let deviceLoading = null
  let accountCache = { at: 0, value: null }
  const reset = () => { generation += 1; accountCache = { at: 0, value: null } }

  async function ensureDevice() {
    const record = await readRecord()
    if (record?.device?.device_id && record?.device?.install_id) return record.device
    if (deviceLoading) return deviceLoading
    const version = generation
    deviceLoading = (async () => {
      const device = await registerDevice()
      if (generation !== version) throw new ProviderError('AUTH', '连接已切换。')
      await patchRecord({ device })
      return device
    })().finally(() => { if (generation === version) deviceLoading = null })
    return deviceLoading
  }

  async function webRaw(path, { method = 'GET', body, cookie, signed = false } = {}) {
    const headers = { 'User-Agent': UA_WEB, Referer: WEB_BASE + '/', Accept: 'application/json, text/plain, */*' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (cookie) headers.Cookie = cookie
    let response, data
    try {
      response = await fetch(WEB_BASE + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'follow', signal: AbortSignal.timeout(25000),
      })
    } catch {
      throw new ProviderError('NET', '暂时连不上番茄服务，已保留本地记录。')
    }
    const text = await response.text()
    if (!text.trim()) throw new ProviderError('NET', '番茄返回了空响应，请稍后再试。')
    try { data = parseResponse(text) } catch { throw new ProviderError('UPSTREAM', '番茄返回了无法解析的数据。') }
    if (response.status === 401 || response.status === 403) throw new ProviderError('AUTH', '番茄登录已失效，请重新扫码。')
    const code = data?.code
    if (LOGIN_ERR_CODES.has(Number(code))) throw new ProviderError('AUTH', '番茄登录已失效，请重新扫码。')
    if (code !== 0 && code != null) throw new ProviderError('UPSTREAM', String(data?.message || `番茄接口错误 ${code}`))
    return data
  }

  async function webPublic(path) {
    return webRaw(path)
  }

  async function verifyCookie(cookie) {
    try {
      const info = await webRaw('/api/user/info/v2', { cookie })
      return { valid: true, name: displayName(info), userId: userIdOf(info), raw: info }
    } catch (error) {
      if (error?.code === 'AUTH') return { valid: false, name: '', userId: '', error }
      throw error
    }
  }

  async function completeRedirect(redirectUrl, sessionKey) {
    const jar = new Map()
    if (redirectUrl) {
      let url = allowedWebUrl(redirectUrl).href
      for (let hop = 0; hop < 10; hop += 1) {
        const headers = { 'User-Agent': UA_WEB, Referer: WEB_BASE + '/', Accept: 'text/html,application/xhtml+xml' }
        if (jar.size) headers.Cookie = [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
        let response
        try {
          response = await fetch(url, {
            redirect: 'manual', headers, signal: AbortSignal.timeout(25000),
          })
        } catch { throw new ProviderError('NET', '番茄登录跳转失败，请重新扫码。') }
        absorbCookies(jar, response)
        const location = response.headers.get('location')
        if ([301, 302, 303, 307, 308].includes(response.status) && location) {
          url = allowedWebUrl(new URL(location, url).href).href
          continue
        }
        break
      }
    }
    let sid = findSessionId(jar)
    if (!sid && sessionKey) { sid = String(sessionKey); jar.set('sessionid', sid) }
    if (!sid) throw new ProviderError('AUTH', '登录确认后没有拿到番茄会话，请重新扫码。')
    const cookie = [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
    const info = await verifyCookie(cookie)
    if (!info.valid) throw new ProviderError('AUTH', '番茄登录校验失败，请重新扫码。')
    return { cookie, name: info.name, userId: info.userId, owner: accountId(info.userId || sid, 'fanqie') }
  }

  async function startQr() {
    const d = await webPublic('/passport/web/get_qrcode/?' + PASSPORT_QS)
    const data = d?.data || {}
    if (data.error_code != null && Number(data.error_code) !== 0) throw new ProviderError('UPSTREAM', '暂时拿不到番茄登录二维码。')
    if (!data.qrcode || !data.token) throw new ProviderError('UPSTREAM', '暂时拿不到番茄登录二维码。')
    return { token: String(data.token), qrcode: String(data.qrcode), expiresAt: Date.now() + 240000 }
  }

  async function pollQr(token) {
    const d = await webPublic('/passport/web/check_qrconnect/?' + PASSPORT_QS + '&token=' + encodeURIComponent(token))
    const data = d?.data || {}
    const status = String(data.status || '').toLowerCase()
    let redirectUrl = ''
    for (const key of ['redirect_url', 'next_url', 'url', 'desc_url']) {
      if (typeof data[key] === 'string' && data[key].startsWith('http')) { redirectUrl = data[key]; break }
    }
    const sessionKey = String(data?.user_data?.session_key || '')
    if (status === 'confirmed' || status === 'success' || status === 'confirm' || status === 'ok') {
      return { status: (redirectUrl || sessionKey) ? 'confirmed' : 'waiting', redirectUrl, sessionKey }
    }
    if (status === 'scanned' || status === 'scan' || status.includes('scanned')) return { status: 'scanned', rawStatus: status }
    if (status.includes('expire')) return { status: 'expired' }
    if (status.includes('cancel') || status.includes('refuse')) return { status: 'cancelled' }
    return { status: 'waiting', rawStatus: status }
  }

  async function remoteShelf(record) {
    if (!record?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
    const data = await webRaw('/reading/bookapi/bookshelf/info/v1/?' + SHELF_QS, { cookie: record.cookie })
    const rows = data?.data?.book_shelf_info
    const raw = asList(rows, true)
    const partial = [data, data.data, rows].some(item =>
      [item?.has_more, item?.hasMore].some(flag => ![undefined, null, false, '0', 0, 'false'].includes(flag)))
    if (partial || raw.some(row => !/^\d+$/.test(String(row?.book_id ?? row?.bookId ?? '')))) {
      throw new ProviderError('SYNC', '番茄书架数据不完整，已保留本机书架。')
    }
    const ids = raw.map(row => String(row?.book_id ?? row?.bookId ?? '')).filter(Boolean)
    const rich = new Map()
    for (let offset = 0; offset < ids.length; offset += 50) {
      try {
        const info = await webRaw('/api/book/simple/info', { method: 'POST', body: { book_ids: ids.slice(offset, offset + 50) }, cookie: record.cookie })
        for (const row of asList(info?.data)) {
          const id = String(row?.book_id ?? row?.bookId ?? '')
          if (id) rich.set(id, row)
        }
      } catch (error) {
        if (error?.code === 'AUTH') throw error
      }
    }
    let progress = []
    try {
      const p = await webRaw('/api/reader/book/progress', { cookie: record.cookie })
      progress = asList(p?.data)
    } catch (error) {
      if (error?.code === 'AUTH') throw error
    }
    const progressById = new Map(progress.map(row => [String(row?.book_id ?? row?.bookId ?? ''), row]))
    return raw.map((row) => {
      const id = String(row?.book_id ?? row?.bookId ?? '')
      const extra = rich.get(id) || {}
      const prog = progressById.get(id) || {}
      const timestamp = normalizeTimestamp(prog.read_timestamp ?? prog.read_timestamp_ms)
      return {
        sourceId: id, bookId: id,
        title: String(extra.book_name ?? extra.bookName ?? row.book_name ?? row.title ?? `番茄小说 ${id}`),
        author: String(extra.author_name ?? extra.authorName ?? row.author_name ?? row.author ?? ''),
        cover: String(extra.thumb_url ?? extra.cover ?? row.cover ?? ''),
        itemId: String(prog.item_id ?? ''), paragraphId: Math.max(0, Number(prog.read_progress) || 0),
        updatedAt: timestamp, percent: 0,
      }
    }).filter(item => item.sourceId)
  }

  async function signedJson(method, path, { body, extraQuery, authenticate = false, record: supplied } = {}) {
    const record = supplied || await readRecord()
    if (authenticate && !record?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
    const device = await ensureDevice()
    const response = await signedCall(device, method, path, { body, extraQuery, cookies: authenticate ? record.cookie : undefined })
    const text = await response.text()
    if (!text.trim()) throw new ProviderError('UPSTREAM', '番茄接口返回空响应，请稍后再试。')
    let data
    try { data = parseResponse(text) } catch { throw new ProviderError('UPSTREAM', '番茄接口返回了无法解析的数据。') }
    const code = Number(data?.code)
    if (code === 103006) throw new ProviderError('AUTH', '番茄登录已失效，请重新扫码。')
    if (data?.code != null && code !== 0) {
      const error = new ProviderError('SYNC', String(data?.message || `番茄接口错误 ${data.code}`))
      error.upstreamCode = data.code
      throw error
    }
    return data
  }

  async function readCloudProgress({ book, chapters = [], record: supplied }) {
    const record = supplied || await readRecord()
    if (!record?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
    const bookId = String(book.sourceId)
    let chapterUid = ''
    if (!/^[1-9]\d*$/.test(bookId)) throw new ProviderError('BADREQ', '番茄书号无效。')
    let paragraphIndex = null
    let primaryFailed = false
    let updatedAt = 0
    try {
      const data = await signedJson('POST', '/reading/bookapi/read_progress/get/v', {
        body: { book_ids: { 0: [JSON.rawJSON(bookId)] } }, authenticate: true, record,
      })
      const info = asList(data?.data, true).find(row => String(row?.book_id ?? row?.bookId) === bookId)
      if (info) {
        chapterUid = String(info.item_id ?? info.itemId ?? '')
        paragraphIndex = paragraph(info.paragraph_id ?? info.paragraphId)
        updatedAt = normalizeTimestamp(info.read_timestamp_ms ?? info.read_timestamp)
      }
    } catch (error) {
      if (error?.code === 'AUTH') throw error
      primaryFailed = true
    }
    if (!chapterUid) {
      const data = await webRaw('/api/reader/book/progress', { cookie: record.cookie })
      const info = asList(data?.data, true).find(row => String(row?.book_id ?? row?.bookId) === bookId)
      if (!info && primaryFailed) throw new ProviderError('SYNC', '无法核对云端进度，已暂停上传。')
      if (!info) return null
      chapterUid = String(info.item_id ?? info.itemId ?? '')
      paragraphIndex = paragraph(info.read_progress)
      updatedAt = normalizeTimestamp(info.read_timestamp ?? info.read_timestamp_ms)
    }
    if (!chapterUid || paragraphIndex == null) throw new ProviderError('SYNC', '云端进度缺少章节或段落，已保留本机位置。')
    const ids = book.chapterIds || chapters.map(ch => ch.chapterId)
    const chapterIndex = ids.findIndex(id => String(id) === chapterUid)
    const count = chapters[chapterIndex]?.blocks?.length
    if (chapterIndex < 0 || (count && paragraphIndex >= count))
      throw new ProviderError('STALE', '云端位置与本机目录或正文不一致，请刷新后重试。')
    const chapterRatio = count ? paragraphIndex / count : 0
    const wholePercent = Math.round(100 * (chapterIndex + chapterRatio) / ids.length)
    return {
      progress: { chapterUid, chapterOffset: paragraphIndex, paragraphIndex, chapterIndex, chapterRatio, wholePercent, updatedAt, source: 'fanqie' },
    }
  }

  async function writeCloudProgress({ book, snapshot, totalParagraphs = 0, record: supplied }) {
    const record = supplied || await readRecord()
    if (!record?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
    if (!Number.isSafeInteger(snapshot.paragraphIndex) || snapshot.paragraphIndex < 0)
      throw new ProviderError('SYNC', '缺少有效段落位置，未上传。')
    const paragraph = snapshot.paragraphIndex
    const body = {
      books: [{
        book_id: String(book.sourceId), item_id: String(snapshot.chapterUid), book_type: 0,
        read_timestamp_ms: Date.now(), page_progress_rate: totalParagraphs ? paragraph / totalParagraphs : 0,
        paragraph_id: String(paragraph), paragraph_offset: 0,
        progress_pos_info_v2: { start_container_index: paragraph, start_element_index: 0, start_element_offset: 0 },
        genre_type: 0, tone_id: 0, check_timestamp: false, channel_id: 0, cur_channel_id: 0,
        current_play_time: 0, progress_type: 0, is_local_book: false, page_index: 0, listen_and_read: false,
      }],
    }
    const data = await signedJson('POST', '/reading/bookapi/read_progress/upload/v', { body, authenticate: true, record })
    if (Number(data?.code) !== 0) return { accepted: false, error: String(data?.message || '番茄未确认接收进度。') }
    return { accepted: true, raw: data }
  }

  return {
    id: 'fanqie', label: '番茄小说', get generation() { return generation }, reset,
    async startQr() { return startQr() },
    async pollQr(token) { return pollQr(token) },
    async completeQr(redirectUrl, sessionKey) { return completeRedirect(redirectUrl, sessionKey) },
    async login({ cookie }) {
      const raw = String(cookie ?? '').trim()
      if (!raw) throw new ProviderError('BADREQ', '番茄 Cookie 是空的。')
      const pairs = parseCookie(raw)
      const sid = findSessionId(pairs)
      if (!sid) throw new ProviderError('AUTH', 'Cookie 里没有 sessionid，无法连接番茄账号。')
      const info = await verifyCookie(raw)
      if (!info.valid) throw new ProviderError('AUTH', '番茄 Cookie 已失效，请重新扫码。')
      const items = await remoteShelf({ cookie: raw })
      return { account: info.name || '番茄账号', userId: info.userId, owner: accountId(info.userId || sid, 'fanqie'), shelfCount: items.length }
    },
    async check() {
      const record = await readRecord()
      if (!record?.cookie) return { valid: false, code: 'AUTH', reason: '尚未连接番茄账号。' }
      const info = await verifyCookie(record.cookie)
      return { valid: info.valid, code: info.valid ? '' : 'AUTH', reason: info.valid ? '' : '番茄登录已失效，请重新扫码。' }
    },
    async shelf() { return remoteShelf(await readRecord()) },
    async addToShelf(bookId, record) {
      const rec = record || await readRecord()
      if (!rec?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
      return webRaw('/reading/bookapi/bookshelf/add/v?aid=1967', {
        method: 'POST', cookie: rec.cookie,
        body: { add_book_source: 0, identify_data: [{ asterisked: false, book_id: String(bookId), book_type: 0, modify_time: Date.now() }] },
      })
    },
    async removeFromShelf(bookId, record) {
      const rec = record || await readRecord()
      if (!rec?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
      return webRaw('/reading/bookapi/bookshelf/delete/v?aid=1967', {
        method: 'POST', cookie: rec.cookie,
        body: { identify_data: [{ book_id: String(bookId), book_type: 0, modify_time: Date.now() }] },
      })
    },
    readCloudProgress, writeCloudProgress,
    async commentStats(bookId, chapterId) {
      const data = await signedJson('GET', `/novel/commentapi/idea/list/${chapterId}/v1/`, { extraQuery: { compliance_status: '1' } })
      const raw = data?.data?.data || {}
      const out = {}
      for (const [key, value] of Object.entries(raw)) if (Number(value?.count) > 0) out[Number(key)] = Number(value.count)
      return out
    },
    async comments({ bookId, chapterId, paragraphIndex, cursor = '', sort = 1, count = 20 }) {
      const body = {
        chapter_id: String(chapterId), comment_source: 2, comment_type: 1, group_type: 15, count: Number(count), sort: Number(sort), cursor: String(cursor || ''),
        business_param: { book_id: String(bookId), item_version: '0', para_index: Number(paragraphIndex) || 0 },
      }
      const data = await signedJson('POST', `/novel/commentapi/comment/list/${chapterId}/v1/`, { body, extraQuery: { compliance_status: '1' } })
      const payload = data?.data || {}
      const info = payload.common_list_info || {}
      return { items: asList(payload.data_list).map(row => normalizeComment(row.comment || row)), cursor: info.cursor || '', hasMore: Boolean(info.has_more), total: Number(info.total) || 0 }
    },
    async replies({ commentId, cursor = '', count = 20 }) {
      const body = { comment_id: String(commentId), comment_source: 5, comment_type: 1, group_type: 15, count: Number(count), cursor: String(cursor || '') }
      const data = await signedJson('POST', `/novel/commentapi/reply/list/${commentId}/v1/`, { body, extraQuery: { compliance_status: '1' } })
      const payload = data?.data || {}
      const info = payload.common_list_info || {}
      return { items: asList(payload.reply_list).map(row => normalizeComment(row.reply || row)), cursor: info.cursor || '', hasMore: Boolean(info.has_more) }
    },
    async addComment({ bookId, chapterId, paragraphIndex, paragraphContent = '', text }) {
      const value = String(text ?? '').trim()
      if (!value) throw new ProviderError('BADREQ', '段评内容不能为空。')
      if (value.length > 500) throw new ProviderError('BADREQ', '段评不能超过 500 字。')
      const para = Math.max(0, Number(paragraphIndex) || 0)
      const body = {
        aid: 1967, text: value, group_id: String(chapterId), group_type: 15, data_type: 1, comment_type: 0, commit_source: 2,
        business_param: { book_id: String(bookId), item_version: '0', pos_v1: { start_para_index: para, end_para_index: para, start_word_pos: 0, end_word_pos: 0 }, para_content: String(paragraphContent || '') },
      }
      const data = await signedJson('POST', '/novel/commentapi/comment/add/v1/', { body, extraQuery: { compliance_status: '0' }, authenticate: true })
      const comment = data?.data?.comment_info
      if (!comment) throw new ProviderError('SYNC', '番茄未返回新段评，请刷新后确认。')
      return normalizeComment(comment)
    },
    async replyComment({ bookId, chapterId, paragraphIndex, paragraphContent = '', text, commentId, replyToUserId, replyToReplyId }) {
      const value = String(text ?? '').trim()
      if (!value) throw new ProviderError('BADREQ', '回复内容不能为空。')
      if (value.length > 500) throw new ProviderError('BADREQ', '回复不能超过 500 字。')
      if (!commentId || !replyToUserId) throw new ProviderError('BADREQ', '缺少被回复的段评或用户信息。')
      const para = Math.max(0, Number(paragraphIndex) || 0)
      const body = {
        aid: 1967, text: value, group_id: String(chapterId), group_type: 15, data_type: 1, commit_source: 8,
        reply_to_comment_id: String(commentId), reply_to_userid: String(replyToUserId),
        business_param: { book_id: String(bookId), item_version: '0', pos_v1: { start_para_index: para, end_para_index: para, start_word_pos: 0, end_word_pos: 0 }, para_content: String(paragraphContent || '') },
      }
      if (replyToReplyId) body.reply_to_replyid = String(replyToReplyId)
      const data = await signedJson('POST', '/novel/commentapi/reply/add/v1/', { body, extraQuery: { compliance_status: '0' }, authenticate: true })
      const reply = data?.data?.reply
      if (!reply) throw new ProviderError('SYNC', '番茄未返回新回复，请刷新后确认。')
      return normalizeComment(reply)
    },
  }
}
