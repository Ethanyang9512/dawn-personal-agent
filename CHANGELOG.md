# Changelog

## v0.3.0 · 2026-12-12

- Send `我的进展` for a model-free overview. Tasks waiting for your reply come first. Report receipts are checked against the current artifacts. A successful WeChat handoff cannot establish whether anyone read the message.
- Recall can match a paraphrased question against a single user message. It distinguishes assistant suggestions from user statements and can locate an earlier export by topic, file type and position within one reply.
- With the optional podcast provider enabled, `播客进度` shows scheduled guide and PDF receipts. A standalone `取播客 202` requests the reviewed original, keeps separate receipts and respects the paired account, quiet hours and delivery budget. Weekly reviews flag unresolved gaps.
- The bridge rechecks task withdrawals after a file upload and preserves WeChat acknowledgements during concurrent task updates. Existing data directories and provider commands are unchanged. [Upgrade notes](docs/operation.md#聊天响应与升级)

## v0.2.0 · 2026-11-28

- New installations use a 0.35-second collection window for a lone text message. Bursts, replies with a quote and attachment groups use the normal merge window. Workers signal as soon as a durable result is ready.
- Interactive WeChat can request Fast on new and resumed conversations. Background tasks and reports use Standard. The Codex exec adapter returns numeric usage counters when the provider reports them.
- An optional local podcast provider supports requests, version-bound quotations, full text and explicit saves to Obsidian. The operator can register a reviewed edition for timed delivery to the paired account. The guide and PDF have separate WeChat receipts. [Provider contract](docs/podcasts.md)
- Existing configurations retain their merge settings. The public distribution starts with an empty profile and the podcast integration disabled.

## v0.1.0 · 2026-11-18

First public release. Pair a WeChat account with a dedicated Codex instance, keep attributed conversation records, revisit a decision as new information arrives and revise source-linked Obsidian drafts. The bridge also supports restart recovery, background tasks, reminders, public-source monitoring, digests and weekly reviews.

Includes a clean-install CLI, optional user service definitions, a standalone notebook example and account-free integration tests for Linux and macOS.
