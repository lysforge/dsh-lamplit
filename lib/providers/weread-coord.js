/**
 * WeRead raw chapter coordinate helper.
 *
 * WeRead measures both reading progress `chapterOffset` (`co`) and annotation
 * `range` ("start-end") as 0-based UTF-16 offsets inside the full decoded
 * chapter XHTML (EPUB) or raw decoded chapter text (TXT), after removing only
 * any leading UTF-8 BOM. Stripping tags or cropping to <body> shifts every
 * coordinate earlier and causes misaligned highlights and false sync conflicts.
 */

const NAMED_ENTITIES = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
}

export function stripBom(text) {
  const s = String(text ?? '')
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

function decodeEntityAt(source, pos) {
  if (source[pos] !== '&') return null
  const semi = source.indexOf(';', pos + 1)
  if (semi < 0 || semi - pos > 12) return null
  const body = source.slice(pos + 1, semi)
  if (body.startsWith('#x') || body.startsWith('#X')) {
    const cp = Number.parseInt(body.slice(2), 16)
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      return { ch: String.fromCodePoint(cp), end: semi + 1 }
    }
    return null
  }
  if (body.startsWith('#')) {
    const cp = Number.parseInt(body.slice(1), 10)
    if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
      return { ch: String.fromCodePoint(cp), end: semi + 1 }
    }
    return null
  }
  const named = NAMED_ENTITIES[body.toLowerCase()]
  return named !== undefined ? { ch: named, end: semi + 1 } : null
}

function normalizeText(text) {
  return String(text ?? '').replace(/[\s\u3000\u00a0\u200b]+/gu, '')
}

export function buildPosMap(rawSource, isHtml = true) {
  const source = stripBom(rawSource)
  const chars = []
  const normChars = []
  const normToChar = []
  const len = source.length

  if (!isHtml) {
    for (let i = 0; i < len; i += 1) {
      const ch = source[i]
      const idx = chars.length
      chars.push({ ch, start: i, end: i + 1 })
      if (!/[\s\u3000\u00a0\u200b]/u.test(ch)) {
        normChars.push(ch)
        normToChar.push(idx)
      }
    }
    return { source, isHtml: false, chars, norm: normChars.join(''), normToChar }
  }

  let i = 0
  let skipUntilTag = null
  while (i < len) {
    if (skipUntilTag) {
      const closeRe = new RegExp(`</${skipUntilTag}\\s*>`, 'iy')
      closeRe.lastIndex = i
      const m = closeRe.exec(source)
      if (m) {
        i = closeRe.lastIndex
        skipUntilTag = null
      } else {
        i += 1
      }
      continue
    }
    if (source[i] === '<') {
      if (source.startsWith('<!--', i)) {
        const endComment = source.indexOf('-->', i + 4)
        i = endComment < 0 ? len : endComment + 3
        continue
      }
      const gt = source.indexOf('>', i + 1)
      if (gt < 0) break
      const tagContent = source.slice(i + 1, gt).trim()
      const openMatch = /^(head|script|style)(?:\s|$)/i.exec(tagContent)
      if (openMatch && !tagContent.endsWith('/')) {
        skipUntilTag = openMatch[1].toLowerCase()
      }
      i = gt + 1
      continue
    }
    const start = i
    let ch = source[i]
    let end = i + 1
    if (ch === '&') {
      const decoded = decodeEntityAt(source, i)
      if (decoded) {
        ch = decoded.ch
        end = decoded.end
      }
    }
    i = end
    for (const unit of ch) {
      const idx = chars.length
      chars.push({ ch: unit, start, end })
      if (!/[\s\u3000\u00a0\u200b]/u.test(unit)) {
        normChars.push(unit)
        normToChar.push(idx)
      }
    }
  }
  return { source, isHtml: true, chars, norm: normChars.join(''), normToChar }
}

function fallbackChars(chapter) {
  return Math.max(
    1,
    Number(chapter?.chars) || 0,
    (chapter?.blocks || []).reduce((sum, block) => sum + (block?.x?.length || 0), 0),
  )
}

export function ratioToWereadOffset(chapter, ratio) {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0))
  if (clamped <= 0) return 0
  if (chapter?.coordSource) {
    const map = buildPosMap(chapter.coordSource, chapter.chapterFormat !== 'txt')
    if (map.chars.length > 0) {
      const idx = Math.max(0, Math.min(map.chars.length - 1, Math.round(clamped * (map.chars.length - 1))))
      return map.chars[idx].start
    }
  }
  return Math.max(0, Math.round(fallbackChars(chapter) * clamped))
}

export function wereadOffsetToRatio(chapter, co) {
  const target = Math.max(0, Math.floor(Number(co) || 0))
  if (target <= 0) return 0
  if (chapter?.coordSource) {
    const map = buildPosMap(chapter.coordSource, chapter.chapterFormat !== 'txt')
    if (map.chars.length > 0) {
      let lo = 0
      let hi = map.chars.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (map.chars[mid].start < target) lo = mid + 1
        else hi = mid
      }
      const denom = Math.max(1, map.chars.length - 1)
      return Math.max(0, Math.min(1, Number((lo / denom).toFixed(4))))
    }
  }
  return Math.max(0, Math.min(1, Number((target / fallbackChars(chapter)).toFixed(4))))
}

export function parseWereadRange(rangeStr) {
  const text = String(rangeStr ?? '').trim()
  const parts = text.split('-')
  if (parts.length < 2) return null
  const start = Number(parts[0])
  const end = Number(parts[parts.length - 1])
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return null
  return { start, end }
}

export function resolveWereadRange(rawSource, rangeStr, isHtml = true) {
  const parsed = parseWereadRange(rangeStr)
  if (!parsed) return { ok: false, reason: 'invalid_range' }
  const map = buildPosMap(rawSource, isHtml)
  if (parsed.end > map.source.length) return { ok: false, reason: 'range_out_of_bounds' }
  const picked = []
  let charOffset = -1
  for (let i = 0; i < map.chars.length; i += 1) {
    const item = map.chars[i]
    if (item.start >= parsed.start && item.start < parsed.end) {
      if (charOffset < 0) charOffset = i
      picked.push(item.ch)
    }
  }
  const text = picked.join('')
  const normText = normalizeText(text)
  if (!normText) return { ok: false, reason: 'range_has_no_text' }
  return { ok: true, start: parsed.start, end: parsed.end, charOffset, text, normText }
}

function commonSuffixLen(a, b) {
  let n = 0
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1
  return n
}

function commonPrefixLen(a, b) {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1
  return n
}

export function locateWereadRange(rawSource, quote, options = {}) {
  const isHtml = options.isHtml !== false
  const needle = normalizeText(quote)
  if (!needle) return { ok: false, reason: 'empty_quote' }
  const map = buildPosMap(rawSource, isHtml)
  if (!map.norm) return { ok: false, reason: 'empty_source' }

  const hits = []
  let pos = 0
  while ((pos = map.norm.indexOf(needle, pos)) !== -1) {
    hits.push(pos)
    pos += 1
  }
  if (hits.length === 0) return { ok: false, reason: 'quote_not_found' }

  let chosen = null
  if (hits.length === 1) {
    chosen = hits[0]
  } else {
    const ctxBefore = normalizeText(options.contextBefore)
    const ctxAfter = normalizeText(options.contextAfter)
    if (ctxBefore || ctxAfter) {
      const scored = hits.map((hit) => {
        const beforeSlice = map.norm.slice(Math.max(0, hit - ctxBefore.length), hit)
        const afterStart = hit + needle.length
        const afterSlice = map.norm.slice(afterStart, afterStart + ctxAfter.length)
        return {
          hit,
          score: commonSuffixLen(beforeSlice, ctxBefore) + commonPrefixLen(afterSlice, ctxAfter),
        }
      }).sort((a, b) => b.score - a.score)
      if (scored[0].score >= 3 && scored[0].score > scored[1].score) {
        chosen = scored[0].hit
      }
    }
    if (chosen === null && Number.isFinite(options.hintOffset)) {
      const target = Math.max(0, Number(options.hintOffset))
      const scored = hits.map((hit) => {
        const charIdx = map.normToChar[hit]
        return { hit, dist: Math.abs(charIdx - target) }
      }).sort((a, b) => a.dist - b.dist)
      if (scored[0].dist <= 32 && (scored.length === 1 || scored[1].dist - scored[0].dist >= 48)) {
        chosen = scored[0].hit
      }
    }
  }

  if (chosen === null) return { ok: false, reason: 'quote_ambiguous' }
  const firstChar = map.chars[map.normToChar[chosen]]
  const lastChar = map.chars[map.normToChar[chosen + needle.length - 1]]
  if (!firstChar || !lastChar) return { ok: false, reason: 'coord_out_of_bounds' }
  const range = `${firstChar.start}-${lastChar.end}`
  const verified = resolveWereadRange(map.source, range, isHtml)
  if (!verified.ok || verified.normText !== needle) {
    return { ok: false, reason: 'roundtrip_mismatch' }
  }
  return { ok: true, range, start: firstChar.start, end: lastChar.end, markText: String(quote) }
}
