// Feishu / Lark Mail (e.g. corporate Feishu Mail) adapter via local authenticated lark-cli
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { htmlToPlainText, parseAddress, sanitizeEmailHtml } from './mime-parser.mjs'

function buildSafeEnv() {
  const pathParts = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homedir(), '.local', 'bin'),
    join(homedir(), 'bin'),
    process.env.PATH || '',
  ].filter(Boolean)
  return {
    ...process.env,
    PATH: pathParts.join(':'),
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  }
}

export function resolveLarkCli(customPath = '') {
  const trimmed = String(customPath || '').trim()
  if (trimmed && existsSync(trimmed)) return trimmed
  const candidates = [
    '/opt/homebrew/bin/lark-cli',
    '/usr/local/bin/lark-cli',
    join(homedir(), '.local', 'bin', 'lark-cli'),
    join(homedir(), 'bin', 'lark-cli'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return 'lark-cli'
}

function runLarkCli(args, { customPath = '', timeoutMs = 25_000 } = {}) {
  return new Promise((resolve) => {
    const bin = resolveLarkCli(customPath)
    const child = spawn(bin, args, {
      env: buildSafeEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve({ ok: false, error: 'lark-cli 邮箱请求超时' })
    }, timeoutMs)

    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: false,
        error: err.code === 'ENOENT' ? '未找到 lark-cli，无法自动读取飞书邮箱' : err.message,
      })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const trimmed = stdout.trim()
      let parsed = null
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          const i = trimmed.indexOf('{')
          if (i >= 0) {
            try {
              parsed = JSON.parse(trimmed.slice(i))
            } catch {
              parsed = null
            }
          }
        }
      }
      if (code === 0 && parsed) {
        resolve({ ok: true, data: parsed })
        return
      }
      const msg =
        parsed?.error?.message ||
        parsed?.error?.hint ||
        stderr.trim().slice(0, 220) ||
        `lark-cli mail exited (${code})`
      resolve({ ok: false, error: msg })
    })
  })
}

function parseDateMs(str) {
  if (!str) return 0
  const s = String(str).trim()
  if (/^\d{13}$/.test(s)) return Number(s)
  if (/^\d{10}$/.test(s)) return Number(s) * 1000
  const norm = s.includes('T') ? s : s.replace(' ', 'T')
  const t = Date.parse(norm)
  return Number.isFinite(t) ? t : 0
}

export async function probeFeishuMailProfile(customPath = '') {
  const res = await runLarkCli(
    ['mail', 'user_mailboxes', 'profile', '--as', 'user', '--params', '{"user_mailbox_id":"me"}', '--json'],
    { customPath, timeoutMs: 12_000 }
  )
  if (!res.ok) {
    return { ok: false, error: res.error || '未授权飞书邮箱（可执行 lark-cli auth login --domain mail）' }
  }
  const email = String(res.data?.data?.primary_email_address || '').trim()
  return { ok: true, email: email || 'feishu-mail' }
}

export async function fetchFeishuMailInbox({ customPath = '', limit = 25 } = {}) {
  const maxStr = String(Math.max(5, Math.min(60, limit)))
  const [inboxRes, unreadRes] = await Promise.all([
    runLarkCli(['mail', '+triage', '--as', 'user', '--folder', 'INBOX', '--max', maxStr, '--json'], {
      customPath,
      timeoutMs: 25_000,
    }),
    runLarkCli(['mail', '+triage', '--as', 'user', '--folder', 'INBOX', '--is-unread', '--max', '50', '--json'], {
      customPath,
      timeoutMs: 25_000,
    }),
  ])

  if (!inboxRes.ok) {
    return { ok: false, error: inboxRes.error || '读取飞书邮箱失败' }
  }

  const inboxList = Array.isArray(inboxRes.data?.messages)
    ? inboxRes.data.messages
    : Array.isArray(inboxRes.data?.data?.messages)
      ? inboxRes.data.data.messages
      : []

  const unreadList = unreadRes.ok
    ? Array.isArray(unreadRes.data?.messages)
      ? unreadRes.data.messages
      : Array.isArray(unreadRes.data?.data?.messages)
        ? unreadRes.data.data.messages
        : []
    : []

  const unreadSet = new Set(unreadList.map((m) => String(m?.message_id || '')).filter(Boolean))

  // Merge unread emails that might be older than top N so unread badge stays accurate
  const mergedMap = new Map()
  for (const m of [...inboxList, ...unreadList.slice(0, 15)]) {
    if (!m?.message_id) continue
    mergedMap.set(String(m.message_id), m)
  }

  const items = Array.from(mergedMap.values()).map((m) => {
    const id = String(m.message_id)
    const from = parseAddress(m.from || '')
    const labels = String(m.labels || '')
    const isUnread = unreadSet.has(id) || labels.toUpperCase().includes('UNREAD')
    return {
      remoteId: id,
      threadId: String(m.thread_id || ''),
      subject: String(m.subject || '(无主题)').trim(),
      from,
      to: '',
      date: String(m.date || ''),
      timestampMs: parseDateMs(m.date),
      seen: !isUnread,
      flagged: labels.toUpperCase().includes('FLAGGED') || labels.toUpperCase().includes('IMPORTANT'),
    }
  })

  items.sort((a, b) => b.timestampMs - a.timestampMs)

  return {
    ok: true,
    totalUnseen: unreadSet.size,
    messages: items,
  }
}

export async function fetchFeishuMailBody({ customPath = '', messageId }) {
  const res = await runLarkCli(
    ['mail', '+message', '--as', 'user', '--message-id', String(messageId), '--json'],
    { customPath, timeoutMs: 25_000 }
  )
  if (!res.ok) {
    return { ok: false, error: res.error || '读取邮件正文失败' }
  }
  const d = res.data?.data || res.data || {}
  const from =
    d.head_from && typeof d.head_from === 'object'
      ? {
          name: String(d.head_from.name || d.head_from.mail_address || '未知发件人'),
          address: String(d.head_from.mail_address || ''),
          raw: `${d.head_from.name || ''} <${d.head_from.mail_address || ''}>`.trim(),
        }
      : parseAddress(d.from || '')

  const toList = Array.isArray(d.to)
    ? d.to.map((x) => (typeof x === 'object' ? x.name || x.mail_address : String(x))).join(', ')
    : String(d.to || '')

  const rawHtml = String(d.body_html || '')
  const safeHtml = sanitizeEmailHtml(rawHtml)
  const plainText =
    String(d.body_plain_text || '').trim() ||
    htmlToPlainText(rawHtml) ||
    String(d.body_preview || '').trim()

  const attachments = Array.isArray(d.attachments)
    ? d.attachments.map((a) => ({
        filename: String(a?.filename || a?.name || '附件'),
        contentType: String(a?.content_type || ''),
        size: Number(a?.size || 0),
      }))
    : []

  return {
    ok: true,
    subject: String(d.subject || '(无主题)'),
    from,
    to: toList,
    date: String(d.date_formatted || d.internal_date || ''),
    timestampMs: parseDateMs(d.internal_date || d.date_formatted),
    text: plainText,
    html: safeHtml,
    attachments,
    securityLevel: String(d.security_level || ''),
  }
}

export async function markFeishuMailRead({ customPath = '', messageId }) {
  const res = await runLarkCli(
    [
      'mail',
      '+message-modify',
      '--as',
      'user',
      '--message-ids',
      String(messageId),
      '--remove-label-ids',
      'UNREAD',
      '--json',
    ],
    { customPath, timeoutMs: 15_000 }
  )
  if (!res.ok) {
    return { ok: false, error: res.error || '标记已读失败' }
  }
  return { ok: true }
}
