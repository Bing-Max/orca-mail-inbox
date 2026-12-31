(function () {
  const bridge = window.orca?.plugin

  let state = {
    presets: {},
    settings: { desktopNotifications: true },
    accounts: [],
    totalUnseen: 0,
    lastSyncAt: 0,
    messages: [],
  }

  let selectedAccountId = 'all'
  let unreadOnly = false
  let searchQuery = ''
  let activeMail = null // loaded detail object
  let htmlMode = false
  let selectedProvider = '163'
  let toastTimer = null

  const $ = (id) => document.getElementById(id)

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function showToast(msg) {
    const el = $('toast')
    el.textContent = msg
    el.classList.remove('hidden')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  function fmtRelTime(ms, fallback = '') {
    if (!ms) return fallback
    const diff = Date.now() - ms
    if (diff < 60_000) return '刚刚'
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
    const d = new Date(ms)
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    if (d.toDateString() === now.toDateString()) {
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function fmtBytes(n) {
    if (!n) return ''
    if (n < 1024) return `${n}B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
    return `${(n / 1024 / 1024).toFixed(1)}MB`
  }

  async function req(name, input) {
    if (!bridge || typeof bridge.request !== 'function') {
      throw new Error('Orca plugin bridge unavailable')
    }
    return await bridge.request(name, input)
  }

  function renderHeader() {
    const pill = $('totalUnseenPill')
    if (state.totalUnseen > 0) {
      pill.textContent = `${state.totalUnseen} 未读`
      pill.classList.remove('hidden')
    } else {
      pill.classList.add('hidden')
    }

    const notifyBtn = $('btnNotifyToggle')
    const on = state.settings?.desktopNotifications !== false
    notifyBtn.classList.toggle('muted-off', !on)
    notifyBtn.textContent = on ? '🔔' : '🔕'
    notifyBtn.title = on ? '新邮件桌面通知已开启（点击静音）' : '新邮件桌面通知已关闭（点击开启）'

    $('btnUnreadOnly').classList.toggle('active', unreadOnly)

    if (state.lastSyncAt) {
      const d = new Date(state.lastSyncAt)
      const pad = (n) => String(n).padStart(2, '0')
      $('syncTime').textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    // Account pills
    const pills = [
      `<button class="ml-acct-pill ${selectedAccountId === 'all' ? 'active' : ''}" data-acct="all">全部 (${state.messages.length})</button>`,
    ]
    const errors = []
    for (const a of state.accounts) {
      if (!a.enabled) continue
      const st = a.status || {}
      const unseen = st.visibleUnseen || st.unseenCount || 0
      const hasErr = st.ok === false && st.error
      if (hasErr) errors.push(`${a.label}：${st.error}`)
      pills.push(`
        <button class="ml-acct-pill ${selectedAccountId === a.id ? 'active' : ''} ${hasErr ? 'has-err' : ''}" data-acct="${esc(a.id)}" title="${esc(hasErr ? st.error : a.email)}">
          <span class="ml-dot" style="background:${esc(a.color || '#38bdf8')}"></span>
          <span>${esc(a.label)}</span>
          ${unseen > 0 ? `<span style="color:var(--primary);font-weight:700">${unseen}</span>` : ''}
          ${hasErr ? '<span style="color:var(--danger)">!</span>' : ''}
        </button>`)
    }
    $('accountPills').innerHTML = pills.join('')

    const errBar = $('errorBar')
    if (errors.length > 0) {
      errBar.textContent = errors[0]
      errBar.classList.remove('hidden')
    } else {
      errBar.classList.add('hidden')
    }
  }

  function renderList() {
    const container = $('listView')
    if (!state.accounts.some((a) => a.enabled)) {
      container.innerHTML = `
        <div class="ml-empty">
          <div style="font-size:13px;color:var(--fg);font-weight:600">还没有接入邮箱</div>
          <div>支持 网易 163、QQ 邮箱、Gmail、飞书 / Lark 邮箱和自定义 IMAP，授权码加密存储在系统钥匙串。</div>
          <button class="ml-btn-accent" id="btnEmptyAdd">+ 添加第一个邮箱</button>
        </div>`
      const b = $('btnEmptyAdd')
      if (b) b.addEventListener('click', () => openAccountModal())
      return
    }

    const q = searchQuery.toLowerCase()
    const list = state.messages.filter((m) => {
      if (selectedAccountId !== 'all' && m.accountId !== selectedAccountId) return false
      if (unreadOnly && m.seen) return false
      if (q) {
        const hay = `${m.subject} ${m.fromName} ${m.fromAddress} ${m.accountLabel}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (list.length === 0) {
      container.innerHTML = `<div class="ml-empty"><div>${unreadOnly ? '暂无未读邮件' : '暂无邮件记录'}</div></div>`
      return
    }

    container.innerHTML = list
      .map(
        (m) => `
          <div class="ml-card ${m.seen ? '' : 'unseen'}" data-acct-id="${esc(m.accountId)}" data-remote-id="${esc(m.remoteId)}">
            <div class="ml-card-top">
              ${m.seen ? '' : '<span class="ml-unseen-dot"></span>'}
              <span class="ml-card-from">${esc(m.fromName)}</span>
              <span class="ml-acct-tag">
                <span class="ml-dot" style="background:${esc(m.providerColor || '#38bdf8')}"></span>
                ${esc(m.accountLabel)}
              </span>
              <span class="ml-card-time">${esc(fmtRelTime(m.timestampMs, m.date))}</span>
            </div>
            <div class="ml-card-subject">${esc(m.subject)}</div>
            ${m.fromAddress ? `<div class="ml-card-addr">${esc(m.fromAddress)}</div>` : ''}
          </div>`
      )
      .join('')
  }

  function renderReader() {
    if (!activeMail) {
      $('readerView').classList.add('hidden')
      $('mainHeader').classList.remove('hidden')
      $('listView').classList.remove('hidden')
      return
    }
    $('mainHeader').classList.add('hidden')
    $('listView').classList.add('hidden')
    $('readerView').classList.remove('hidden')

    $('readerAcctPill').innerHTML = `<span class="ml-dot" style="background:${esc(activeMail.providerColor || '#38bdf8')}"></span> ${esc(activeMail.accountLabel)}`
    $('readerSubject').textContent = activeMail.subject || '(无主题)'
    $('readerFrom').textContent = `发件人：${activeMail.fromName}${activeMail.fromAddress ? ` <${activeMail.fromAddress}>` : ''}`
    $('readerTo').textContent = activeMail.to ? `收件人：${activeMail.to}` : ''
    $('readerDate').textContent = activeMail.date ? `时间：${activeMail.date}` : ''

    const attBox = $('readerAttachments')
    if (Array.isArray(activeMail.attachments) && activeMail.attachments.length > 0) {
      attBox.innerHTML = activeMail.attachments
        .map((a) => `<span class="ml-att-chip">📎 ${esc(a.filename)} ${esc(fmtBytes(a.size))}</span>`)
        .join('')
      attBox.classList.remove('hidden')
    } else {
      attBox.classList.add('hidden')
    }

    const hasHtml = Boolean(activeMail.html && activeMail.html.trim())
    $('btnToggleMode').classList.toggle('hidden', !hasHtml)
    $('btnToggleMode').textContent = htmlMode ? '纯文本视图' : '排版视图'

    if (htmlMode && hasHtml) {
      $('readerBodyText').classList.add('hidden')
      $('readerBodyHtml').classList.remove('hidden')
      $('readerBodyHtml').innerHTML = activeMail.html
    } else {
      $('readerBodyHtml').classList.add('hidden')
      $('readerBodyText').classList.remove('hidden')
      $('readerBodyText').textContent = activeMail.text || '（该邮件无正文内容）'
    }
  }

  async function openMail(accountId, remoteId) {
    const summary = state.messages.find((m) => m.accountId === accountId && m.remoteId === remoteId)
    htmlMode = false
    activeMail = {
      accountId,
      remoteId,
      accountLabel: summary?.accountLabel || '',
      providerColor: summary?.providerColor || '#38bdf8',
      subject: summary?.subject || '加载中…',
      fromName: summary?.fromName || '',
      fromAddress: summary?.fromAddress || '',
      to: summary?.to || '',
      date: summary?.date || '',
      text: '正在拉取邮件正文…',
      html: '',
      attachments: [],
    }
    renderReader()

    try {
      const res = await req('mail.readBody', { accountId, remoteId })
      if (!res?.ok) {
        activeMail.text = `正文加载失败：${res?.error || '未知错误'}`
        renderReader()
        return
      }
      if (activeMail && activeMail.accountId === accountId && activeMail.remoteId === remoteId) {
        activeMail = res
        renderReader()
      }
    } catch (err) {
      if (activeMail) {
        activeMail.text = `正文加载失败：${err.message || err}`
        renderReader()
      }
    }
  }

  function renderModalAccounts() {
    const box = $('existingAccountsBox')
    if (!state.accounts.length) {
      box.innerHTML = `<div style="font-size:11px;color:var(--muted)">暂未配置邮箱账号，请在下方选择邮箱类型添加。</div>`
      return
    }
    box.innerHTML = state.accounts
      .map((a) => {
        const err = a.status?.ok === false && a.status?.error ? a.status.error : ''
        return `
          <div class="ml-acct-row">
            <span class="ml-dot" style="background:${esc(a.color || '#38bdf8')}"></span>
            <div class="ml-acct-row-info">
              <div class="ml-acct-row-name">${esc(a.label)} ${a.enabled ? '' : '(已停用)'}</div>
              <div class="ml-acct-row-sub">${esc(a.email)} · ${esc(a.host)}</div>
              ${err ? `<div class="ml-acct-row-err">${esc(err)}</div>` : ''}
            </div>
            <button class="ml-mini-btn" data-toggle-acct="${esc(a.id)}">${a.enabled ? '停用' : '启用'}</button>
            <button class="ml-mini-btn danger" data-del-acct="${esc(a.id)}">删除</button>
          </div>`
      })
      .join('')
  }

  function selectProvider(provider) {
    selectedProvider = provider
    const preset = state.presets?.[provider] || {}
    document.querySelectorAll('.ml-preset-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.provider === provider)
    })
    $('presetGuide').textContent = preset.guide || ''
    const isFeishu = preset.kind === 'lark-cli'
    $('imapFormFields').classList.toggle('hidden', isFeishu)
    $('feishuFormFields').classList.toggle('hidden', !isFeishu)
    if (!isFeishu) {
      $('inpHost').value = preset.host || ''
      $('inpPort').value = preset.port || 993
      const placeholders = {
        '163': 'yourname@163.com',
        qq: '12345678@qq.com',
        gmail: 'yourname@gmail.com',
        custom: 'user@company.com',
      }
      $('inpEmail').placeholder = placeholders[provider] || 'user@example.com'
    }
    $('modalFeedback').classList.add('hidden')
  }

  function openAccountModal() {
    renderModalAccounts()
    selectProvider(selectedProvider)
    $('accountModal').classList.remove('hidden')
  }

  function setModalFeedback(ok, text) {
    const el = $('modalFeedback')
    el.textContent = text
    el.className = `ml-feedback ${ok ? 'ok' : 'err'}`
    el.classList.remove('hidden')
  }

  function readFormInput() {
    const preset = state.presets?.[selectedProvider] || {}
    if (preset.kind === 'lark-cli') {
      return {
        provider: 'feishu',
        label: $('inpFeishuLabel').value.trim() || '飞书邮箱',
      }
    }
    return {
      provider: selectedProvider,
      label: $('inpLabel').value.trim(),
      email: $('inpEmail').value.trim(),
      password: $('inpPassword').value,
      host: $('inpHost').value.trim(),
      port: Number($('inpPort').value) || 993,
    }
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return
    state = { ...state, ...next }
    renderHeader()
    if (!activeMail) renderList()
    if (!$('accountModal').classList.contains('hidden')) renderModalAccounts()
  }

  async function refreshAll(manual = true) {
    const btn = $('btnRefresh')
    btn.classList.add('spinning')
    try {
      const next = await req(manual ? 'mail.refresh' : 'mail.state')
      applyState(next)
      if (manual) showToast('已同步全部邮箱')
    } catch (err) {
      showToast(`同步失败：${err.message || err}`)
    } finally {
      btn.classList.remove('spinning')
    }
  }

  // Event listeners
  $('btnRefresh').addEventListener('click', () => void refreshAll(true))
  $('btnAddAccount').addEventListener('click', () => openAccountModal())
  $('btnCloseModal').addEventListener('click', () => $('accountModal').classList.add('hidden'))

  $('btnNotifyToggle').addEventListener('click', async () => {
    const nextVal = !(state.settings?.desktopNotifications !== false)
    const next = await req('mail.updateSettings', { desktopNotifications: nextVal })
    applyState(next)
    showToast(nextVal ? '已开启新邮件桌面通知' : '已静音桌面通知')
  })

  $('btnUnreadOnly').addEventListener('click', () => {
    unreadOnly = !unreadOnly
    renderHeader()
    renderList()
  })

  $('searchInput').addEventListener('input', (e) => {
    searchQuery = e.target.value.trim()
    renderList()
  })

  $('accountPills').addEventListener('click', (e) => {
    const btn = e.target.closest('.ml-acct-pill')
    if (!btn) return
    selectedAccountId = btn.dataset.acct
    renderHeader()
    renderList()
  })

  $('listView').addEventListener('click', (e) => {
    const card = e.target.closest('.ml-card')
    if (!card) return
    void openMail(card.dataset.acctId, card.dataset.remoteId)
  })

  $('btnBackList').addEventListener('click', () => {
    activeMail = null
    renderReader()
    renderList()
  })

  $('btnToggleMode').addEventListener('click', () => {
    htmlMode = !htmlMode
    renderReader()
  })

  $('btnMarkRead').addEventListener('click', async () => {
    if (!activeMail) return
    const res = await req('mail.markRead', {
      accountId: activeMail.accountId,
      remoteId: activeMail.remoteId,
    })
    if (res?.ok) showToast('已同步标为已读')
    else showToast(res?.error || '已在本地标为已读')
  })

  $('presetGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('.ml-preset-btn')
    if (!btn) return
    selectProvider(btn.dataset.provider)
  })

  $('existingAccountsBox').addEventListener('click', async (e) => {
    const tog = e.target.closest('[data-toggle-acct]')
    if (tog) {
      const next = await req('mail.toggleAccount', { id: tog.dataset.toggleAcct })
      applyState(next)
      return
    }
    const del = e.target.closest('[data-del-acct]')
    if (del) {
      const next = await req('mail.deleteAccount', { id: del.dataset.delAcct })
      if (selectedAccountId === del.dataset.delAcct) selectedAccountId = 'all'
      applyState(next)
      showToast('已删除邮箱并清除钥匙串授权码')
    }
  })

  $('btnTestAcct').addEventListener('click', async () => {
    const payload = readFormInput()
    const btn = $('btnTestAcct')
    btn.disabled = true
    btn.textContent = '测试中…'
    try {
      const res = await req('mail.testAccount', payload)
      if (res?.ok) {
        const extra =
          typeof res.exists === 'number'
            ? `收件箱共 ${res.exists} 封，未读 ${res.unseenCount ?? 0} 封`
            : `已识别账号 ${res.email || ''}`
        setModalFeedback(true, `连接成功！${extra}`)
      } else {
        setModalFeedback(false, res?.error || '连接测试失败')
      }
    } catch (err) {
      setModalFeedback(false, `测试异常：${err.message || err}`)
    } finally {
      btn.disabled = false
      btn.textContent = '测试连接'
    }
  })

  $('btnSaveAcct').addEventListener('click', async () => {
    const payload = readFormInput()
    const btn = $('btnSaveAcct')
    btn.disabled = true
    btn.textContent = '保存同步中…'
    try {
      const res = await req('mail.saveAccount', payload)
      if (res?.state) applyState(res.state)
      if (res?.ok) {
        $('inpLabel').value = ''
        $('inpEmail').value = ''
        $('inpPassword').value = ''
        setModalFeedback(true, '保存并同步成功！')
        showToast('邮箱添加成功')
      } else {
        setModalFeedback(false, res?.error || '保存或同步失败')
      }
    } catch (err) {
      setModalFeedback(false, `保存异常：${err.message || err}`)
    } finally {
      btn.disabled = false
      btn.textContent = '保存并同步'
    }
  })

  if (bridge && typeof bridge.on === 'function') {
    bridge.on('state', (payload) => applyState(payload))
    bridge.on('newMail', (ev) => {
      if (ev?.latest) {
        showToast(`新邮件 [${ev.latest.accountLabel}]：${ev.latest.subject}`)
      }
    })
  }

  void refreshAll(false)
})()
