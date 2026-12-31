// Zero-dependency RFC 2047 / MIME / Chinese charset email parser (Node 20+)

const CHARSET_ALIASES = {
  gb2312: 'gb18030',
  gbk: 'gb18030',
  gb18030: 'gb18030',
  'csgb2312': 'gb18030',
  'x-gbk': 'gb18030',
  big5: 'big5',
  'big5-hkscs': 'big5',
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  'us-ascii': 'utf-8',
  ascii: 'utf-8',
  'iso-8859-1': 'latin1',
  latin1: 'latin1',
  'windows-1252': 'windows-1252',
}

export function decodeBytes(buf, charset = 'utf-8') {
  const key = String(charset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '')
  const mapped = CHARSET_ALIASES[key] || key
  try {
    return new TextDecoder(mapped, { fatal: false }).decode(buf)
  } catch {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(buf)
    } catch {
      return Buffer.from(buf).toString('utf8')
    }
  }
}

export function decodeQuotedPrintableToBuffer(str) {
  // Remove soft line breaks first
  const cleaned = String(str || '').replace(/=\r?\n/g, '')
  const bytes = []
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (ch === '=' && i + 2 < cleaned.length && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

export function decodeRfc2047(input) {
  if (!input) return ''
  // Join adjacent encoded-words separated only by linear whitespace (RFC 2047 §6.2)
  const joined = String(input)
    .replace(/\r?\n[ \t]+/g, ' ')
    .replace(/(\?=\s+)(?==\?[^?]+\?[BbQq]\?)/g, '?=')

  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset, enc, data) => {
    try {
      let buf
      if (enc.toUpperCase() === 'B') {
        buf = Buffer.from(data.replace(/\s+/g, ''), 'base64')
      } else {
        // RFC 2047 Q-encoding: '_' represents 0x20 space
        buf = decodeQuotedPrintableToBuffer(data.replace(/_/g, ' '))
      }
      return decodeBytes(buf, charset)
    } catch {
      return data
    }
  })
}

export function parseAddress(rawHeader) {
  const decoded = decodeRfc2047(String(rawHeader || '')).trim()
  if (!decoded) return { name: '未知发件人', address: '', raw: '' }

  const angleMatch = decoded.match(/^(.*?)<([^<>]+)>\s*$/)
  if (angleMatch) {
    const name = angleMatch[1].trim().replace(/^["']|["']$/g, '').trim()
    const address = angleMatch[2].trim()
    return { name: name || address, address, raw: decoded }
  }
  return { name: decoded, address: decoded.includes('@') ? decoded : '', raw: decoded }
}

export function parseHeaders(headerText) {
  const map = {}
  const unfolded = String(headerText || '').replace(/\r?\n([ \t]+)/g, ' ')
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = line.slice(idx + 1).trim()
    if (!key) continue
    if (map[key]) {
      map[key] = `${map[key]}, ${val}`
    } else {
      map[key] = val
    }
  }
  return map
}

function parseContentType(headerVal) {
  const raw = String(headerVal || 'text/plain; charset=utf-8')
  const parts = raw.split(';')
  const mimeType = (parts[0] || 'text/plain').trim().toLowerCase()
  const params = {}
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=')
    if (eq <= 0) continue
    const k = p.slice(0, eq).trim().toLowerCase()
    const v = p.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    params[k] = v
  }
  return { mimeType, params }
}

function decodeBodyBytes(rawBody, encoding) {
  const enc = String(encoding || '7bit').trim().toLowerCase()
  if (enc === 'base64') {
    const b64 = String(rawBody || '').replace(/[^A-Za-z0-9+/=]/g, '')
    return Buffer.from(b64, 'base64')
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableToBuffer(rawBody)
  }
  return Buffer.from(rawBody || '', 'latin1')
}

export function sanitizeEmailHtml(html) {
  if (!html) return ''
  let s = String(html)
  // Strip dangerous tags and their contents
  s = s
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|form|input|button|textarea|select|meta|link|base)[^>]*>[\s\S]*?<\/(?:iframe|object|embed|applet|form|textarea|select)>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|form|input|button|meta|link|base)[^>]*\/?>/gi, '')
  // Strip inline event handlers and javascript: / data: URIs
  s = s
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"')
    .replace(/src\s*=\s*(["'])\s*cid:[^"']*\1/gi, 'src="" data-cid-removed="1"')
  // Ensure links open safely
  s = s.replace(/<a\b([^>]*)>/gi, '<a$1 target="_blank" rel="noopener noreferrer">')
  return s.trim()
}

export function htmlToPlainText(html) {
  if (!html) return ''
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return Number.isFinite(code) ? String.fromCharCode(code) : ''
    })
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function splitHeaderAndBody(rawLatin1) {
  const idxCrlf = rawLatin1.indexOf('\r\n\r\n')
  const idxLf = rawLatin1.indexOf('\n\n')
  let idx = -1
  let sepLen = 0
  if (idxCrlf >= 0 && (idxLf < 0 || idxCrlf < idxLf)) {
    idx = idxCrlf
    sepLen = 4
  } else if (idxLf >= 0) {
    idx = idxLf
    sepLen = 2
  }
  if (idx < 0) return { headerText: rawLatin1, bodyText: '' }
  return {
    headerText: rawLatin1.slice(0, idx),
    bodyText: rawLatin1.slice(idx + sepLen),
  }
}

function walkPart(rawLatin1, result, depth = 0) {
  if (depth > 8) return
  const { headerText, bodyText } = splitHeaderAndBody(rawLatin1)
  const headers = parseHeaders(headerText)
  const { mimeType, params } = parseContentType(headers['content-type'])
  const disposition = String(headers['content-disposition'] || '').toLowerCase()
  const encoding = headers['content-transfer-encoding'] || '7bit'

  if (mimeType.startsWith('multipart/') && params.boundary) {
    const boundary = `--${params.boundary}`
    const chunks = bodyText.split(boundary)
    for (let i = 1; i < chunks.length; i++) {
      let part = chunks[i]
      if (!part || part.startsWith('--')) continue
      part = part.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
      walkPart(part, result, depth + 1)
    }
    return
  }

  // Extract filename if attachment
  const filenameMatch =
    String(headers['content-disposition'] || '').match(/filename\*?=(?:"([^"]+)"|([^;\s]+))/i) ||
    String(headers['content-type'] || '').match(/name\*?=(?:"([^"]+)"|([^;\s]+))/i)
  const rawFilename = filenameMatch ? filenameMatch[1] || filenameMatch[2] || '' : ''
  const filename = rawFilename ? decodeRfc2047(rawFilename.replace(/^utf-8''/i, '')) : ''

  const isAttachment =
    disposition.startsWith('attachment') ||
    (filename && !mimeType.startsWith('text/'))

  if (isAttachment) {
    const bytes = decodeBodyBytes(bodyText, encoding)
    result.attachments.push({
      filename: filename || `attachment.${mimeType.split('/')[1] || 'bin'}`,
      contentType: mimeType,
      size: bytes.length,
    })
    return
  }

  if (mimeType === 'text/plain') {
    const bytes = decodeBodyBytes(bodyText, encoding)
    const decoded = decodeBytes(bytes, params.charset || 'utf-8').trim()
    if (decoded) result.textParts.push(decoded)
    return
  }

  if (mimeType === 'text/html') {
    const bytes = decodeBodyBytes(bodyText, encoding)
    const decoded = decodeBytes(bytes, params.charset || 'utf-8').trim()
    if (decoded) result.htmlParts.push(decoded)
  }
}

export function parseRawEmail(rawBuffer) {
  const rawLatin1 = Buffer.isBuffer(rawBuffer)
    ? rawBuffer.toString('latin1')
    : String(rawBuffer || '')
  const { headerText } = splitHeaderAndBody(rawLatin1)
  const headers = parseHeaders(headerText)

  const result = { textParts: [], htmlParts: [], attachments: [] }
  walkPart(rawLatin1, result, 0)

  const rawHtml = result.htmlParts.join('\n')
  const safeHtml = sanitizeEmailHtml(rawHtml)
  const plainText = result.textParts.join('\n\n').trim() || htmlToPlainText(rawHtml)

  const from = parseAddress(headers.from)
  const to = decodeRfc2047(headers.to || '')
  const subject = decodeRfc2047(headers.subject || '').trim() || '(无主题)'
  const dateStr = headers.date || ''
  const timestampMs = dateStr ? Date.parse(dateStr) || 0 : 0

  return {
    subject,
    from,
    to,
    date: dateStr,
    timestampMs,
    messageIdHeader: headers['message-id'] || '',
    text: plainText,
    html: safeHtml,
    attachments: result.attachments,
  }
}
