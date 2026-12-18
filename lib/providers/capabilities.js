/**
 * Unified provider capability declarations.
 *
 * A capability is only true when Lamplit has a tested read/write path for it.
 * The UI must consult these flags instead of branching on the provider name.
 */

const EMPTY = Object.freeze({
  qrLogin: false,
  shelfRead: false,
  shelfWrite: false,
  progressRead: false,
  progressWrite: false,
  highlightRead: false,
  highlightWrite: false,
  thoughtRead: false,
  thoughtWrite: false,
  commentRead: false,
  commentWrite: false,
  replyWrite: false,
})

const CAPABILITIES = Object.freeze({
  // MiuRead-style Web session: QR login, shelf read, progress and annotation writes.
  weread: Object.freeze({
    ...EMPTY,
    qrLogin: true,
    shelfRead: true,
    progressRead: true,
    progressWrite: true,
    highlightRead: true,
    highlightWrite: true,
    thoughtRead: true,
    thoughtWrite: true,
    commentRead: true,
  }),
  // Fanqie reader-style account session: shelf add/remove, paragraph progress and comments.
  fanqie: Object.freeze({
    ...EMPTY,
    qrLogin: true,
    shelfRead: true,
    shelfWrite: true,
    progressRead: true,
    progressWrite: true,
    thoughtRead: true,
    thoughtWrite: true,
    commentRead: true,
    commentWrite: true,
    replyWrite: true,
  }),
  github: Object.freeze({ ...EMPTY, shelfRead: true }),
  local: Object.freeze({ ...EMPTY }),
})

export function capabilitiesFor(providerId) {
  return { ...(CAPABILITIES[providerId] || EMPTY) }
}

/** Extra precision metadata kept separate from the boolean capability contract. */
export function progressPrecisionFor(providerId) {
  if (providerId === 'weread') return 'chapter-offset'
  if (providerId === 'fanqie') return 'paragraph'
  return 'chapter'
}

export { CAPABILITIES as PROVIDER_CAPABILITIES }
