// Zero-dependency RFC 3501 + RFC 2971 (IMAP ID for NetEase 163/126) IMAPS client over node:tls
import tls from 'node:tls'
import { decodeRfc2047, parseAddress, parseHeaders, parseRawEmail } from './mime-parser.mjs'

function quoteImapString(str) {
  const s = String(str ?? '')
  // If contains CR/LF or non-ASCII, caller should use literal; otherwise quoted string
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function hasUnsafeImapChars(str) {
  return /[\r\n\x00-\x1f\x7f-\uffff]/.test(String(str ?? ''))
}

class ImapConnection {
  constructor({ host, port = 993, timeoutMs = 15_000 }) {
    this.host = host
    this.port = Number(port) || 993
    this.timeoutMs = timeoutMs
    this.socket = null
    this.buf = Buffer.alloc(0)
    this.tagSeq = 0
    this.pending = null
    this.closed = false
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.destroy()
        reject(new Error(`连接 ${this.host}:${this.port} 超时`))
      }, this.timeoutMs)

      this.socket = tls.connect(
        {
          host: this.host,
          port: this.port,
          servername: this.host,
          rejectUnauthorized: true,
        },
        () => {
          // Wait for server greeting line "* OK ..."
        }
      )

      this.socket.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk])
        if (!settled) {
          const crlf = this.buf.indexOf('\r\n')
          if (crlf >= 0) {
            const greeting = this.buf.subarray(0, crlf).toString('utf8')
            this.buf = this.buf.subarray(crlf + 2)
            settled = true
            clearTimeout(timer)
            if (greeting.startsWith('* OK') || greeting.startsWith('* PREAUTH')) {
              resolve(greeting)
            } else {
              this.destroy()
              reject(new Error(`服务器拒绝连接：${greeting.slice(0, 120)}`))
            }
            this._drainBuffer()
          }
          return
        }
        this._drainBuffer()
      })

      this.socket.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`TLS 连接失败 (${this.host}:${this.port})：${err.message}`))
          return
        }
        if (this.pending) {
          const p = this.pending
          this.pending = null
          clearTimeout(p.timer)
          p.reject(err)
        }
      })

      this.socket.on('close', () => {
        this.closed = true
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`连接被服务器关闭 (${this.host}:${this.port})`))
          return
        }
        if (this.pending) {
          const p = this.pending
          this.pending = null
          clearTimeout(p.timer)
          p.reject(new Error('IMAP 连接意外中断'))
        }
      })
    })
  }

  _drainBuffer() {
    while (this.pending) {
      const p = this.pending
      // If we are waiting for exact literal bytes
      if (p.waitingLiteral > 0) {
        if (this.buf.length < p.waitingLiteral) return
        const litBuf = this.buf.subarray(0, p.waitingLiteral)
        this.buf = this.buf.subarray(p.waitingLiteral)
        p.currentBlock.literals.push(litBuf)
        p.waitingLiteral = 0
        continue
      }

      const crlf = this.buf.indexOf('\r\n')
      if (crlf < 0) return
      const lineStr = this.buf.subarray(0, crlf).toString('latin1')
      this.buf = this.buf.subarray(crlf + 2)

      // Check for command continuation "+"
      if (p.onContinuation && lineStr.startsWith('+')) {
        p.onContinuation(lineStr)
        continue
      }

      // Check if line ends with an IMAP literal size marker {12345}
      const litMatch = lineStr.match(/\{(\d+)\}$/)
      if (litMatch) {
        const size = Number(litMatch[1])
        if (!p.currentBlock) {
          p.currentBlock = { lines: [], literals: [] }
        }
        p.currentBlock.lines.push(lineStr)
        p.waitingLiteral = size
        continue
      }

      // Flush any open block or record line
      if (p.currentBlock) {
        p.currentBlock.lines.push(lineStr)
        // A FETCH block finishes when parentheses balance or next untagged/tagged starts;
        // Wait: if lineStr itself is tagged completion, finish block first!
        if (lineStr.startsWith(`${p.tag} `)) {
          p.blocks.push(p.currentBlock)
          p.currentBlock = null
          this._finishPending(p, lineStr)
          continue
        }
        // Check if this untagged response is complete (no trailing literal)
        p.blocks.push(p.currentBlock)
        p.currentBlock = null
        continue
      }

      if (lineStr.startsWith(`${p.tag} `)) {
        this._finishPending(p, lineStr)
        continue
      }

      p.lines.push(lineStr)
    }
  }

  _finishPending(p, statusLine) {
    this.pending = null
    clearTimeout(p.timer)
    const rest = statusLine.slice(p.tag.length + 1)
    const sp = rest.indexOf(' ')
    const status = (sp >= 0 ? rest.slice(0, sp) : rest).toUpperCase()
    const message = sp >= 0 ? rest.slice(sp + 1) : ''
    if (status === 'OK') {
      p.resolve({ status, message, lines: p.lines, blocks: p.blocks })
    } else {
      p.reject(new Error(`${status}: ${message}`))
    }
  }

  command(cmdText, timeoutMs = 20_000) {
    if (this.closed || !this.socket) {
      return Promise.reject(new Error('IMAP 连接已关闭'))
    }
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending && this.pending.tag === tag) {
          this.pending = null
          reject(new Error(`IMAP 命令超时 (${cmdText.split(' ')[0]})`))
        }
      }, timeoutMs)

      this.pending = {
        tag,
        lines: [],
        blocks: [],
        currentBlock: null,
        waitingLiteral: 0,
        timer,
        resolve,
        reject,
      }
      this.socket.write(`${tag} ${cmdText}\r\n`, 'utf8')
    })
  }

  async login(username, password) {
    if (!hasUnsafeImapChars(username) && !hasUnsafeImapChars(password)) {
      return await this.command(`LOGIN ${quoteImapString(username)} ${quoteImapString(password)}`)
    }
    // Use AUTHENTICATE PLAIN for non-ASCII / special characters
    const b64 = Buffer.from(`\u0000${username}\u0000${password}`, 'utf8').toString('base64')
    return await this.command(`AUTHENTICATE PLAIN ${b64}`)
  }

  async sendClientId() {
    // RFC 2971 IMAP ID — required by NetEase 163 / 126 / yeah.net before SELECT/EXAMINE!
    try {
      await this.command(
        'ID ("name" "OrcaMailInbox" "version" "1.0.0" "vendor" "Orca" "support-email" "mail@orca.local")',
        8_000
      )
    } catch {
      // Servers without RFC 2971 support return BAD/NO; safe to ignore
    }
  }

  async logout() {
    try {
      if (!this.closed && this.socket) {
        await this.command('LOGOUT', 3_000)
      }
    } catch {
      // ignore
    } finally {
      this.destroy()
    }
  }

  destroy() {
    this.closed = true
    if (this.socket) {
      try {
        this.socket.destroy()
      } catch {
        // ignore
      }
      this.socket = null
    }
  }
}

function parseMailboxMeta(lines) {
  let exists = 0
  let unseen = 0
  for (const line of lines || []) {
    const ex = line.match(/^\*\s+(\d+)\s+EXISTS/i)
    if (ex) exists = Number(ex[1])
    const un = line.match(/UNSEEN\s+(\d+)/i)
    if (un) unseen = Number(un[1])
  }
  return { exists, unseen }
}

function parseSearchUids(lines) {
  const uids = []
  for (const line of lines || []) {
    if (/^\*\s+SEARCH\b/i.test(line)) {
      const rest = line.replace(/^\*\s+SEARCH\s*/i, '').trim()
      if (!rest) continue
      for (const tok of rest.split(/\s+/)) {
        const n = Number(tok)
        if (Number.isInteger(n) && n > 0) uids.push(n)
      }
    }
  }
  return uids
}

function parseFetchHeaderBlock(block) {
  const metaText = (block.lines || []).join(' ')
  const uidMatch = metaText.match(/\bUID\s+(\d+)/i)
  const uid = uidMatch ? Number(uidMatch[1]) : 0
  const flagsMatch = metaText.match(/\bFLAGS\s*\(([^)]*)\)/i)
  const flagsRaw = flagsMatch ? flagsMatch[1] : ''
  const seen = /\\Seen\b/i.test(flagsRaw)
  const flagged = /\\Flagged\b/i.test(flagsRaw)
  const dateMatch = metaText.match(/\bINTERNALDATE\s+"([^"]+)"/i)
  const internalDate = dateMatch ? dateMatch[1] : ''
  const sizeMatch = metaText.match(/\bRFC822\.SIZE\s+(\d+)/i)
  const size = sizeMatch ? Number(sizeMatch[1]) : 0

  const headerBuf = block.literals?.[0] || Buffer.alloc(0)
  const headers = parseHeaders(headerBuf.toString('latin1'))
  const from = parseAddress(headers.from)
  const to = decodeRfc2047(headers.to || '')
  const subject = decodeRfc2047(headers.subject || '').trim() || '(无主题)'
  const dateStr = headers.date || internalDate
  const timestampMs =
    (headers.date ? Date.parse(headers.date) : 0) ||
    (internalDate ? Date.parse(internalDate) : 0) ||
    0

  return {
    uid,
    seen,
    flagged,
    size,
    subject,
    from,
    to,
    date: dateStr,
    timestampMs,
    messageIdHeader: headers['message-id'] || '',
  }
}

export function formatFriendlyImapError(err, provider = '') {
  const raw = err instanceof Error ? err.message : String(err || '未知错误')
  const low = raw.toLowerCase()
  if (low.includes('unsafe login') || low.includes('kefu@188')) {
    return '网易邮箱拒绝登录：请确认已在网页端 163 邮箱「设置 → POP3/SMTP/IMAP」开启 IMAP 并使用生成的客户端授权码（不是网页登录密码）'
  }
  if (low.includes('auth') || low.includes('login') || low.includes('invalid credentials') || low.includes('password')) {
    if (provider === '163') return '163 邮箱认证失败：请使用网易邮箱设置中开启 IMAP 后生成的「客户端授权密码」'
    if (provider === 'qq') return 'QQ 邮箱认证失败：请使用 QQ 邮箱「设置 → 账户」生成的 16 位 IMAP 授权码'
    if (provider === 'gmail') return 'Gmail 认证失败：请确认已开启 Google 两步验证并使用 16 位「应用专用密码 (App Password)」'
    return `邮箱认证失败：请检查账号与授权码是否正确（${raw.slice(0, 90)}）`
  }
  return raw
}

export async function testImapAccount({ host, port = 993, username, password, provider = '' }) {
  const conn = new ImapConnection({ host, port, timeoutMs: 15_000 })
  try {
    await conn.connect()
    await conn.login(username, password)
    await conn.sendClientId()
    const exam = await conn.command('EXAMINE INBOX')
    const meta = parseMailboxMeta(exam.lines)
    let unseenCount = meta.unseen
    try {
      const searchUnseen = await conn.command('UID SEARCH UNSEEN')
      unseenCount = parseSearchUids(searchUnseen.lines).length
    } catch {
      // keep fallback
    }
    await conn.logout()
    return { ok: true, exists: meta.exists, unseenCount }
  } catch (err) {
    conn.destroy()
    return { ok: false, error: formatFriendlyImapError(err, provider) }
  }
}

export async function fetchImapInbox({ host, port = 993, username, password, provider = '', limit = 25 }) {
  const conn = new ImapConnection({ host, port, timeoutMs: 20_000 })
  try {
    await conn.connect()
    await conn.login(username, password)
    await conn.sendClientId()
    await conn.command('EXAMINE INBOX')

    const allRes = await conn.command('UID SEARCH ALL', 20_000)
    const allUids = parseSearchUids(allRes.lines)
    const unseenRes = await conn.command('UID SEARCH UNSEEN', 20_000)
    const unseenSet = new Set(parseSearchUids(unseenRes.lines))

    if (allUids.length === 0) {
      await conn.logout()
      return { ok: true, totalUnseen: 0, messages: [] }
    }

    const recentUids = allUids.slice(-Math.max(1, Math.min(60, limit))).reverse()
    const uidSeq = recentUids.join(',')

    const fetchRes = await conn.command(
      `UID FETCH ${uidSeq} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE)])`,
      25_000
    )

    const items = []
    for (const block of fetchRes.blocks || []) {
      const parsed = parseFetchHeaderBlock(block)
      if (!parsed.uid) continue
      if (unseenSet.has(parsed.uid)) parsed.seen = false
      items.push(parsed)
    }

    items.sort((a, b) => (b.timestampMs || b.uid) - (a.timestampMs || a.uid))
    await conn.logout()

    return {
      ok: true,
      totalUnseen: unseenSet.size,
      messages: items,
    }
  } catch (err) {
    conn.destroy()
    return { ok: false, error: formatFriendlyImapError(err, provider) }
  }
}

export async function fetchImapMessageBody({ host, port = 993, username, password, provider = '', uid }) {
  const conn = new ImapConnection({ host, port, timeoutMs: 25_000 })
  try {
    await conn.connect()
    await conn.login(username, password)
    await conn.sendClientId()
    await conn.command('EXAMINE INBOX')

    const fetchRes = await conn.command(`UID FETCH ${Number(uid)} (UID FLAGS INTERNALDATE BODY.PEEK[])`, 30_000)
    const block = (fetchRes.blocks || [])[0]
    if (!block || !block.literals?.[0]) {
      await conn.logout()
      return { ok: false, error: '未找到该邮件正文内容' }
    }

    const parsed = parseRawEmail(block.literals[0])
    const metaLine = (block.lines || []).join(' ')
    const seen = /\\Seen\b/i.test(metaLine)

    await conn.logout()
    return {
      ok: true,
      uid: Number(uid),
      seen,
      ...parsed,
    }
  } catch (err) {
    conn.destroy()
    return { ok: false, error: formatFriendlyImapError(err, provider) }
  }
}

export async function markImapMessageSeen({ host, port = 993, username, password, provider = '', uid }) {
  const conn = new ImapConnection({ host, port, timeoutMs: 15_000 })
  try {
    await conn.connect()
    await conn.login(username, password)
    await conn.sendClientId()
    await conn.command('SELECT INBOX')
    await conn.command(`UID STORE ${Number(uid)} +FLAGS.SILENT (\\Seen)`)
    await conn.logout()
    return { ok: true }
  } catch (err) {
    conn.destroy()
    return { ok: false, error: formatFriendlyImapError(err, provider) }
  }
}
