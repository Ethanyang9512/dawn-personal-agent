# Changelog

## v0.2.0 · 2026-11-28

- New installations use a 0.35-second collection window for a lone text message. Bursts, replies with a quote and attachment groups use the normal merge window. Workers signal as soon as a durable result is ready.
- Interactive WeChat can request Fast on new and resumed conversations. Background tasks and reports use Standard. The Codex exec adapter returns numeric usage counters when the provider reports them.
- An optional local podcast provider supports requests, version-bound quotations, full text and explicit saves to Obsidian. The operator can register a reviewed edition for timed delivery to the paired account. The guide and PDF have separate WeChat receipts. [Provider contract](docs/podcasts.md)
- Existing configurations retain their merge settings. The public distribution starts with an empty profile and the podcast integration disabled.

## v0.1.0 · 2026-11-18

First public release. Pair a WeChat account with a dedicated Codex instance, keep attributed conversation records, revisit a decision as new information arrives and revise source-linked Obsidian drafts. The bridge also supports restart recovery, background tasks, reminders, public-source monitoring, digests and weekly reviews.

Includes a clean-install CLI, optional user service definitions, a standalone notebook example and account-free integration tests for Linux and macOS.
