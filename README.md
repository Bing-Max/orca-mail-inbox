# Multi-Mail Inbox · 多邮箱聚合 for Orca

Unified multi-account email inbox right in Orca's sidebar — stay in flow while monitoring **NetEase 163 (网易 163 邮箱)**, **QQ Mail (QQ 邮箱)**, **Gmail**, **Feishu / Lark Mail**, and **custom IMAP** accounts with live unread badges and native desktop notifications.

[Open in Orca](https://orca.dev/plugins/bing-max.multi-mail-inbox?catalog=community)

![Cover](images/cover.jpg)

## Features

- **Multi-Provider Aggregation**:
  - **NetEase 163 / 126 / yeah.net**: Built-in RFC 2971 `IMAP ID` handshake right after `LOGIN`, eliminating NetEase's `Unsafe Login` rejection automatically.
  - **QQ Mail**: One-click `imap.qq.com:993` SSL preset with 16-character authorization code.
  - **Gmail**: One-click `imap.gmail.com:993` SSL preset with Google App Password.
  - **Feishu / Lark Mail**: Optional zero-password integration via local authenticated `lark-cli --as user`.
  - **Custom IMAP**: Any standard IMAPS (TLS/993) mailbox.
- **Zero External Dependencies**: Pure Node.js `node:tls` IMAPS client and full RFC 2047 / MIME / Chinese charset (`UTF-8`, `GB18030`, `GBK`, `GB2312`, `Big5`) decoder.
- **Privacy & Security First**:
  - **100% Local**: Connects directly from your machine to your IMAP servers over TLS (`rejectUnauthorized: true`). Zero relay servers, zero telemetry, zero tracking.
  - **OS Keychain Encryption**: All IMAP authorization codes and app passwords are stored exclusively via Orca's `secrets:own` encrypted OS keychain API — never saved in plain text.
  - **Safe Email Reader**: Strips `<script>`, `<iframe>`, `on*` handlers, and `javascript:` links before rendering optional HTML previews.
- **Real-Time Alerts**: Background polling updates the Orca status bar unread count and triggers native desktop notifications (`notifications:show`) for newly arrived unread emails.

![Preview](images/preview-inbox.jpg)

## Installation

1. In Orca, open **Settings → Plugins** and ensure the **Community** catalog is enabled, then search for **Multi-Mail Inbox**.
2. Or install locally via CLI:

```bash
git clone https://github.com/Bing-Max/orca-mail-inbox.git
orca plugin install ./orca-mail-inbox
```

## Quick Setup for IMAP Accounts

- **NetEase 163**: Enable IMAP in Webmail (`设置 → POP3/SMTP/IMAP`) and use the generated **client authorization password** (not your web login password).
- **QQ Mail**: Enable IMAP in Webmail (`设置 → 账户`) and use the generated **16-character authorization code**.
- **Gmail**: Enable 2-Step Verification and create a **16-character App Password** under Google Account → Security.
- **Feishu / Lark Mail**: Run `lark-cli auth login --domain mail` once locally; the plugin auto-detects it with no password required.

## License

MIT
