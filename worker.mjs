import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import {
  fetchImapInbox,
  fetchImapMessageBody,
  markImapMessageSeen,
  testImapAccount,
} from './lib/imap-client.mjs'
import {
  fetchFeishuMailBody,
  fetchFeishuMailInbox,
  markFeishuMailRead,
  probeFeishuMailProfile,
} from './lib/feishu-mail.mjs'

const STORAGE_ACCOUNTS = 'mail.accounts'
const STORAGE_NOTIFIED_IDS = 'mail.notifiedIds'
const STORAGE_LOCALLY_READ = 'mail.locallyReadIds'
const STORAGE_BOOTSTRAPPED = 'mail.feishuBootstrapped'
const MAX_TRACKED = 1000

const PROVIDER_PRESETS = {
  '163': {
    provider: '163',
    name: '网易 163 邮箱',
    shortLabel: '163',
    color: '#e11d48',
    host: 'imap.163.com',
    port: 993,
    kind: 'imap',
    guide: '请在网页版 163 邮箱「设置 → POP3/SMTP/IMAP」开启 IMAP 服务，并填入生成的客户端授权密码（非网页密码）。插件已内置 RFC 2971 IMAP ID 握手，不会触发网易安全拦截。',
  },
  qq: {
    provider: 'qq',
    name: 'QQ 邮箱',
    shortLabel: 'QQ',
    color: '#38bdf8',
    host: 'imap.qq.com',
    port: 993,
    kind: 'imap',
    guide: '请在网页版 QQ 邮箱「设置 → 账户 → POP3/IMAP 服务」开启 IMAP，并填入生成的 16 位授权码。',
  },
  gmail: {
    provider: 'gmail',
    name: 'Gmail',
    shortLabel: 'Gmail',
    color: '#f59e0b',
    host: 'imap.gmail.com',
    port: 993,
    kind: 'imap',
    guide: '请在 Google 账号开启两步验证后，于「安全性 → 应用专用密码」生成 16 位应用密码并填入（需确保本机可访问 imap.gmail.com:993）。',
  },
  feishu: {
    provider: 'feishu',
    name: '飞书 / Lark 邮箱',
    shortLabel: '飞书邮箱',
    color: '#14b8a6',
    host: 'lark-cli',
    port: 0,
    kind: 'lark-cli',
    guide: '直接复用本机已授权的 lark-cli（--as user）读取飞书 / Lark 邮箱，无需输入密码。如未授权请在终端执行 lark-cli auth login --domain mail。',
  },
  custom: {
    provider: 'custom',
    name: '自定义 IMAP 邮箱',
    shortLabel: 'IMAP',
    color: '#a78bfa',
    host: '',
    port: 993,
    kind: 'imap',
    guide: '支持任意开启 IMAPS (SSL/TLS 993) 的邮箱（如 126、yeah.net、Outlook、阿里云邮箱、企业邮箱等）。',
  },
}

let activeCleanup = null

function toStrictJson(v) {
  return JSON.parse(JSON.stringify(v))
}

function resolveOrcaCli() {
  const envCmd = String(process.env.ORCA_CLI_COMMAND || '').trim()
  if (envCmd && existsSync(envCmd)) return envCmd
  if (process.platform === 'darwin') {
    const macCli = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (existsSync(macCli)) return macCli
  }
  return 'orca'
}

function execOrca(args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    execFile(resolveOrcaCli(), args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || err.message || '') })
        return
      }
      resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function secretKey(accountId) {
  return `mail.pwd.${accountId}`
}

export async function deactivate() {
  if (typeof activeCleanup === 'function') {
    const fn = activeCleanup
    activeCleanup = null
    try {
      fn()
    } catch {
      // ignore
    }
  }
}

export default async function activate(orca) {
  let disposed = false
  let pollTimer = null
  let syncInFlight = null
  let ownPluginKey = null

  let settings = {
    pollIntervalSec: 60,
    desktopNotifications: true,
    maxPerAccount: 25,
    larkCliPath: '',
  }

  // Account shape: { id, provider, kind, label, email, host, port, color, enabled }
  let accounts = []
  let accountStatus = {} // { [accountId]: { ok, error, unseenCount, lastSyncAt, syncing } }
  let messagesByAccount = {} // { [accountId]: MessageSummary[] }
  let bodyCache = new Map() // key -> full body
  let notifiedSet = new Set()
  let locallyReadSet = new Set()
  let baselineSeeded = false
  let lastSyncAt = 0

  async function loadPersisted() {
    try {
      const savedSettings = await orca.settings.get()
      if (savedSettings && typeof savedSettings === 'object') {
        settings = { ...settings, ...savedSettings }
      }
    } catch {
      // ignore
    }

    try {
      const savedAccounts = await orca.storage.get(STORAGE_ACCOUNTS)
      if (Array.isArray(savedAccounts)) {
        accounts = savedAccounts.filter((a) => a && typeof a === 'object' && a.id)
      }
      const savedNotified = await orca.storage.get(STORAGE_NOTIFIED_IDS)
      if (Array.isArray(savedNotified) && savedNotified.length > 0) {
        notifiedSet = new Set(savedNotified.slice(-MAX_TRACKED))
        baselineSeeded = true
      }
      const savedRead = await orca.storage.get(STORAGE_LOCALLY_READ)
      if (Array.isArray(savedRead)) {
        locallyReadSet = new Set(savedRead.slice(-MAX_TRACKED))
      }
    } catch {
      // ignore
    }

    // Auto-bootstrap Feishu / Lark Mail via lark-cli once if authenticated
    try {
      const bootstrapped = await orca.storage.get(STORAGE_BOOTSTRAPPED)
      const hasFeishu = accounts.some((a) => a.kind === 'lark-cli')
      if (!bootstrapped && !hasFeishu) {
        const probe = await probeFeishuMailProfile(settings.larkCliPath)
        if (probe.ok) {
          accounts.push({
            id: 'feishu-auto',
            provider: 'feishu',
            kind: 'lark-cli',
            label: probe.email.includes('@') ? probe.email.split('@')[1].split('.')[0].toUpperCase() + ' 飞书邮箱' : '飞书邮箱',
            email: probe.email,
            host: 'lark-cli',
            port: 0,
            color: PROVIDER_PRESETS.feishu.color,
            enabled: true,
          })
          await orca.storage.set(STORAGE_ACCOUNTS, toStrictJson(accounts))
        }
        await orca.storage.set(STORAGE_BOOTSTRAPPED, true)
      }
    } catch {
      // ignore
    }
  }

  async function saveAccounts() {
    try {
      await orca.storage.set(STORAGE_ACCOUNTS, toStrictJson(accounts))
    } catch {
      // ignore
    }
  }

  async function saveSets() {
    try {
      await orca.storage.set(STORAGE_NOTIFIED_IDS, Array.from(notifiedSet).slice(-MAX_TRACKED))
      await orca.storage.set(STORAGE_LOCALLY_READ, Array.from(locallyReadSet).slice(-MAX_TRACKED))
    } catch {
      // ignore
    }
  }

  async function resolveOwnPluginKey() {
    if (ownPluginKey) return ownPluginKey
    const res = await execOrca(['plugin', 'list', '--json'])
    if (res.ok) {
      try {
        const parsed = JSON.parse(res.stdout)
        const list = Array.isArray(parsed?.result?.plugins) ? parsed.result.plugins : []
        const found = list.find((p) => String(p?.pluginKey || '').endsWith('.multi-mail-inbox'))
        if (found?.pluginKey) {
          ownPluginKey = found.pluginKey
          return ownPluginKey
        }
      } catch {
        // ignore
      }
    }
    return 'local.multi-mail-inbox'
  }

  async function openMailPanel() {
    const key = await resolveOwnPluginKey()
    await execOrca(['plugin', 'open', key, '--panel', 'mail-inbox-panel'])
  }

  function collectAllMessages() {
    const all = []
    for (const acct of accounts) {
      if (!acct.enabled) continue
      const list = messagesByAccount[acct.id] || []
      for (const m of list) {
        all.push({
          ...m,
          seen: m.seen || locallyReadSet.has(m.key),
        })
      }
    }
    all.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0))
    return all
  }

  function computeTotalUnseen(allMsgs) {
    // Prefer server-reported unseen minus newly locally-read, floored by visible unseen
    let count = 0
    for (const acct of accounts) {
      if (!acct.enabled) continue
      const list = messagesByAccount[acct.id] || []
      const visibleUnseen = list.filter((m) => !m.seen && !locallyReadSet.has(m.key)).length
      const reported = accountStatus[acct.id]?.unseenCount
      if (typeof reported === 'number' && reported >= visibleUnseen) {
        count += visibleUnseen > 0 ? Math.max(visibleUnseen, reported) : reported
      } else {
        count += visibleUnseen
      }
    }
    return Math.max(count, allMsgs.filter((m) => !m.seen).length)
  }

  async function updateStatusBar() {
    const all = collectAllMessages()
    const totalUnseen = computeTotalUnseen(all)
    const enabledCount = accounts.filter((a) => a.enabled).length

    let text = '邮箱'
    let tone = 'neutral'
    let tooltip = '多邮箱聚合收件箱 · 点击打开侧边栏'

    if (enabledCount === 0) {
      text = '邮箱 · 未配置'
      tooltip = '尚未添加任何邮箱，点击侧边栏添加 163 / QQ / Gmail / 飞书邮箱'
    } else if (totalUnseen > 0) {
      text = `邮箱 ${totalUnseen}`
      tone = 'accent'
      const top = all.find((m) => !m.seen) || all[0]
      tooltip = top
        ? `${totalUnseen} 封未读邮件（共 ${enabledCount} 个邮箱）\n最新：[${top.accountLabel}] ${top.fromName}\n${top.subject}`
        : `${totalUnseen} 封未读邮件`
    } else {
      tooltip = `已连接 ${enabledCount} 个邮箱 · 暂无未读邮件`
    }

    try {
      await orca.host.call('statusBar.update', {
        id: 'mail-inbox-badge',
        text: text.slice(0, 32),
        tone,
        tooltip: tooltip.slice(0, 240),
      })
    } catch {
      // ignore
    }
  }

  function buildPayload() {
    const messages = collectAllMessages()
    const totalUnseen = computeTotalUnseen(messages)
    const enrichedAccounts = accounts.map((a) => {
      const st = accountStatus[a.id] || { ok: true, error: '', unseenCount: 0, lastSyncAt: 0 }
      const visibleUnseen = (messagesByAccount[a.id] || []).filter(
        (m) => !m.seen && !locallyReadSet.has(m.key)
      ).length
      return {
        ...a,
        status: {
          ...st,
          visibleUnseen,
        },
      }
    })
    return toStrictJson({
      presets: PROVIDER_PRESETS,
      settings,
      accounts: enrichedAccounts,
      totalUnseen,
      lastSyncAt,
      messages,
    })
  }

  function broadcastState() {
    try {
      orca.panels.post('state', buildPayload())
    } catch {
      // ignore
    }
  }

  async function syncOneAccount(acct) {
    const limit = Math.max(10, Math.min(60, Number(settings.maxPerAccount) || 25))
    if (acct.kind === 'lark-cli') {
      const res = await fetchFeishuMailInbox({ customPath: settings.larkCliPath, limit })
      if (!res.ok) {
        accountStatus[acct.id] = {
          ok: false,
          error: res.error || '飞书邮箱同步失败',
          unseenCount: accountStatus[acct.id]?.unseenCount || 0,
          lastSyncAt: Date.now(),
        }
        return []
      }
      const normalized = (res.messages || []).map((m) => ({
        key: `${acct.id}:${m.remoteId}`,
        accountId: acct.id,
        accountLabel: acct.label,
        provider: acct.provider,
        providerColor: acct.color || PROVIDER_PRESETS.feishu.color,
        remoteId: m.remoteId,
        uid: null,
        subject: m.subject,
        fromName: m.from?.name || '未知发件人',
        fromAddress: m.from?.address || '',
        to: m.to || acct.email,
        date: m.date,
        timestampMs: m.timestampMs,
        seen: m.seen,
        flagged: m.flagged,
      }))
      messagesByAccount[acct.id] = normalized
      accountStatus[acct.id] = {
        ok: true,
        error: '',
        unseenCount: res.totalUnseen,
        lastSyncAt: Date.now(),
      }
      return normalized
    }

    // Standard IMAPS account
    let password = ''
    try {
      password = (await orca.secrets.get(secretKey(acct.id))) || ''
    } catch {
      password = ''
    }
    if (!password) {
      accountStatus[acct.id] = {
        ok: false,
        error: '缺少授权码/密码，请在账号设置中重新输入',
        unseenCount: 0,
        lastSyncAt: Date.now(),
      }
      return []
    }

    const res = await fetchImapInbox({
      host: acct.host,
      port: acct.port || 993,
      username: acct.email,
      password,
      provider: acct.provider,
      limit,
    })
    if (!res.ok) {
      accountStatus[acct.id] = {
        ok: false,
        error: res.error || 'IMAP 同步失败',
        unseenCount: accountStatus[acct.id]?.unseenCount || 0,
        lastSyncAt: Date.now(),
      }
      return []
    }

    const normalized = (res.messages || []).map((m) => ({
      key: `${acct.id}:${m.uid}`,
      accountId: acct.id,
      accountLabel: acct.label,
      provider: acct.provider,
      providerColor: acct.color || PROVIDER_PRESETS[acct.provider]?.color || '#a78bfa',
      remoteId: String(m.uid),
      uid: m.uid,
      subject: m.subject,
      fromName: m.from?.name || '未知发件人',
      fromAddress: m.from?.address || '',
      to: m.to || acct.email,
      date: m.date,
      timestampMs: m.timestampMs,
      seen: m.seen,
      flagged: m.flagged,
      size: m.size || 0,
    }))
    messagesByAccount[acct.id] = normalized
    accountStatus[acct.id] = {
      ok: true,
      error: '',
      unseenCount: res.totalUnseen,
      lastSyncAt: Date.now(),
    }
    return normalized
  }

  async function doSyncAll() {
    if (disposed) return buildPayload()
    const enabled = accounts.filter((a) => a.enabled)
    const results = await Promise.all(enabled.map((a) => syncOneAccount(a)))
    const flattened = results.flat()

    const freshUnseen = []
    if (!baselineSeeded) {
      for (const m of flattened) {
        notifiedSet.add(m.key)
      }
      if (flattened.length > 0) {
        baselineSeeded = true
        await saveSets()
      }
    } else {
      let dirty = false
      for (const m of flattened) {
        if (notifiedSet.has(m.key)) continue
        notifiedSet.add(m.key)
        dirty = true
        if (!m.seen && !locallyReadSet.has(m.key)) {
          freshUnseen.push(m)
        }
      }
      if (dirty) await saveSets()
    }

    lastSyncAt = Date.now()
    await updateStatusBar()
    broadcastState()

    if (freshUnseen.length > 0 && settings.desktopNotifications && orca.host.has('notifications.show')) {
      try {
        if (freshUnseen.length <= 2) {
          for (const m of freshUnseen) {
            await orca.host.call('notifications.show', {
              title: `[${m.accountLabel}] ${m.fromName}`.slice(0, 120),
              body: m.subject.slice(0, 260),
            })
          }
        } else {
          const top = freshUnseen[0]
          await orca.host.call('notifications.show', {
            title: `收到 ${freshUnseen.length} 封新邮件`,
            body: `最新：[${top.accountLabel}] ${top.fromName} — ${top.subject}`.slice(0, 260),
          })
        }
      } catch {
        // ignore
      }
      try {
        orca.panels.post('newMail', toStrictJson({ count: freshUnseen.length, latest: freshUnseen[0] }))
      } catch {
        // ignore
      }
    }

    return buildPayload()
  }

  function syncAll() {
    if (syncInFlight) return syncInFlight
    syncInFlight = doSyncAll().finally(() => {
      syncInFlight = null
    })
    return syncInFlight
  }

  function schedulePoll() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const sec = Math.max(30, Number(settings.pollIntervalSec) || 60)
    pollTimer = setInterval(() => {
      if (!disposed) void syncAll()
    }, sec * 1000)
  }

  async function readEmailBody(accountId, remoteId) {
    const acct = accounts.find((a) => a.id === accountId)
    if (!acct) return { ok: false, error: '邮箱账号不存在' }
    const cacheKey = `${accountId}:${remoteId}`

    if (bodyCache.has(cacheKey)) {
      return toStrictJson({ ok: true, ...bodyCache.get(cacheKey) })
    }

    let res
    if (acct.kind === 'lark-cli') {
      res = await fetchFeishuMailBody({ customPath: settings.larkCliPath, messageId: remoteId })
    } else {
      const password = (await orca.secrets.get(secretKey(acct.id))) || ''
      if (!password) return { ok: false, error: '未读取到邮箱授权码，请重新配置账号' }
      res = await fetchImapMessageBody({
        host: acct.host,
        port: acct.port || 993,
        username: acct.email,
        password,
        provider: acct.provider,
        uid: Number(remoteId),
      })
    }

    if (!res.ok) return toStrictJson(res)
    const detail = {
      key: cacheKey,
      accountId: acct.id,
      accountLabel: acct.label,
      provider: acct.provider,
      providerColor: acct.color,
      remoteId: String(remoteId),
      subject: res.subject,
      fromName: res.from?.name || '未知发件人',
      fromAddress: res.from?.address || '',
      to: res.to || acct.email,
      date: res.date || '',
      text: res.text || '',
      html: res.html || '',
      attachments: res.attachments || [],
    }
    bodyCache.set(cacheKey, detail)
    if (bodyCache.size > 40) {
      const firstKey = bodyCache.keys().next().value
      bodyCache.delete(firstKey)
    }

    // Mark locally read immediately upon opening
    if (!locallyReadSet.has(cacheKey)) {
      locallyReadSet.add(cacheKey)
      await saveSets()
      await updateStatusBar()
      broadcastState()
    }

    return toStrictJson({ ok: true, ...detail })
  }

  async function markRemoteRead(accountId, remoteId) {
    const acct = accounts.find((a) => a.id === accountId)
    if (!acct) return { ok: false, error: '邮箱账号不存在' }
    const key = `${accountId}:${remoteId}`

    locallyReadSet.add(key)
    const list = messagesByAccount[accountId] || []
    for (const m of list) {
      if (m.key === key) m.seen = true
    }
    await saveSets()

    let res
    if (acct.kind === 'lark-cli') {
      res = await markFeishuMailRead({ customPath: settings.larkCliPath, messageId: remoteId })
    } else {
      const password = (await orca.secrets.get(secretKey(acct.id))) || ''
      if (!password) {
        await updateStatusBar()
        broadcastState()
        return { ok: true, localOnly: true }
      }
      res = await markImapMessageSeen({
        host: acct.host,
        port: acct.port || 993,
        username: acct.email,
        password,
        provider: acct.provider,
        uid: Number(remoteId),
      })
    }

    if (accountStatus[accountId]?.unseenCount > 0) {
      accountStatus[accountId].unseenCount = Math.max(0, accountStatus[accountId].unseenCount - 1)
    }
    await updateStatusBar()
    broadcastState()
    return toStrictJson(res)
  }

  await loadPersisted()

  const settingsListener = orca.settings.onDidChange(async () => {
    try {
      const latest = await orca.settings.get()
      if (latest && typeof latest === 'object') {
        settings = { ...settings, ...latest }
        schedulePoll()
        broadcastState()
      }
    } catch {
      // ignore
    }
  })

  const disposables = [
    settingsListener,
    orca.panels.handle('mail.state', async () => {
      if (!lastSyncAt && accounts.some((a) => a.enabled)) {
        return await syncAll()
      }
      return buildPayload()
    }),
    orca.panels.handle('mail.refresh', async () => {
      return await syncAll()
    }),
    orca.panels.handle('mail.readBody', async (input) => {
      const req = input && typeof input === 'object' ? input : {}
      return await readEmailBody(String(req.accountId || ''), String(req.remoteId || ''))
    }),
    orca.panels.handle('mail.markRead', async (input) => {
      const req = input && typeof input === 'object' ? input : {}
      return await markRemoteRead(String(req.accountId || ''), String(req.remoteId || ''))
    }),
    orca.panels.handle('mail.testAccount', async (input) => {
      const req = input && typeof input === 'object' ? input : {}
      const provider = String(req.provider || 'custom')
      const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.custom
      if (preset.kind === 'lark-cli') {
        const p = await probeFeishuMailProfile(settings.larkCliPath)
        return toStrictJson(p)
      }
      const host = String(req.host || preset.host || '').trim()
      const port = Number(req.port || preset.port || 993)
      const email = String(req.email || '').trim()
      const password = String(req.password || '')
      if (!host || !email || !password) {
        return toStrictJson({ ok: false, error: '请填写完整的 IMAP 服务器、邮箱地址与授权码' })
      }
      const res = await testImapAccount({ host, port, username: email, password, provider })
      return toStrictJson(res)
    }),
    orca.panels.handle('mail.saveAccount', async (input) => {
      const req = input && typeof input === 'object' ? input : {}
      const provider = String(req.provider || 'custom')
      const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.custom
      const id = String(req.id || `${provider}-${Date.now().toString(36)}`)

      if (preset.kind === 'lark-cli') {
        const probe = await probeFeishuMailProfile(settings.larkCliPath)
        if (!probe.ok) return toStrictJson(probe)
        const existingIdx = accounts.findIndex((a) => a.id === id || a.kind === 'lark-cli')
        const acct = {
          id: existingIdx >= 0 ? accounts[existingIdx].id : id,
          provider: 'feishu',
          kind: 'lark-cli',
          label: String(req.label || '').trim() || '飞书邮箱',
          email: probe.email,
          host: 'lark-cli',
          port: 0,
          color: preset.color,
          enabled: true,
        }
        if (existingIdx >= 0) accounts[existingIdx] = acct
        else accounts.push(acct)
        await saveAccounts()
        await syncOneAccount(acct)
        // Seed existing emails of newly added account so it doesn't spam 25 historical notifications
        for (const m of messagesByAccount[acct.id] || []) notifiedSet.add(m.key)
        await saveSets()
        await updateStatusBar()
        broadcastState()
        return toStrictJson({ ok: true, account: acct, state: buildPayload() })
      }

      const email = String(req.email || '').trim()
      const host = String(req.host || preset.host || '').trim()
      const port = Number(req.port || preset.port || 993)
      const label = String(req.label || '').trim() || `${preset.shortLabel} (${email.split('@')[0]})`
      const password = String(req.password || '')

      if (!email || !host) {
        return toStrictJson({ ok: false, error: '请填写邮箱地址和 IMAP 服务器地址' })
      }
      const existingIdx = accounts.findIndex((a) => a.id === id)
      if (existingIdx < 0 && !password) {
        return toStrictJson({ ok: false, error: '请填写邮箱授权码 / 应用专用密码' })
      }

      if (password) {
        await orca.secrets.set(secretKey(id), password)
      }

      const acct = {
        id,
        provider,
        kind: 'imap',
        label,
        email,
        host,
        port,
        color: preset.color,
        enabled: true,
      }
      if (existingIdx >= 0) accounts[existingIdx] = acct
      else accounts.push(acct)
      await saveAccounts()

      // Sync this account immediately and seed historical messages into notifiedSet
      await syncOneAccount(acct)
      for (const m of messagesByAccount[acct.id] || []) notifiedSet.add(m.key)
      await saveSets()
      await updateStatusBar()
      broadcastState()

      const st = accountStatus[acct.id]
      if (st && !st.ok) {
        return toStrictJson({ ok: false, error: st.error, state: buildPayload() })
      }
      return toStrictJson({ ok: true, account: acct, state: buildPayload() })
    }),
    orca.panels.handle('mail.toggleAccount', async (input) => {
      const id = String(input?.id || '')
      const acct = accounts.find((a) => a.id === id)
      if (acct) {
        acct.enabled = !acct.enabled
        await saveAccounts()
        if (acct.enabled) await syncOneAccount(acct)
        await updateStatusBar()
        broadcastState()
      }
      return buildPayload()
    }),
    orca.panels.handle('mail.deleteAccount', async (input) => {
      const id = String(input?.id || '')
      accounts = accounts.filter((a) => a.id !== id)
      delete messagesByAccount[id]
      delete accountStatus[id]
      try {
        await orca.secrets.delete(secretKey(id))
      } catch {
        // ignore
      }
      await saveAccounts()
      await updateStatusBar()
      broadcastState()
      return buildPayload()
    }),
    orca.panels.handle('mail.updateSettings', async (input) => {
      if (input && typeof input === 'object') {
        for (const [k, v] of Object.entries(input)) {
          if (k in settings) {
            settings[k] = v
            try {
              await orca.settings.set(k, v)
            } catch {
              // ignore
            }
          }
        }
        schedulePoll()
        broadcastState()
      }
      return buildPayload()
    }),
    orca.commands.register('multi-mail-inbox.open', async () => {
      await openMailPanel()
    }),
    orca.commands.register('multi-mail-inbox.refresh', async () => {
      await syncAll()
    }),
  ]

  await updateStatusBar()
  if (accounts.some((a) => a.enabled)) {
    void syncAll()
  }
  schedulePoll()

  const cleanup = () => {
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    for (const d of disposables) {
      try {
        d?.dispose?.()
      } catch {
        // ignore
      }
    }
  }
  activeCleanup = cleanup
  return { dispose: cleanup }
}
