# MCP tools

IDs are normalized: `message_id` = `<account_id>:<provider_id>`, so a message can be fetched without naming the account again. List tools page with `cursor`. Read tools carry `readOnlyHint`; sending carries `destructiveHint`.

| Tool | Purpose | Key parameters | Status |
| --- | --- | --- | --- |
| `list_accounts` | Mailboxes of the current user with provider, send policy and status | — | P0 |
| `search_messages` | Search one mailbox, or all with `account_id: "all"` | `query`, `from`, `to`, `subject`, `since`, `until`, `folder`, `has_attachment`, `unread`, `limit`, `cursor` | P0 |
| `get_message` | Full normalized message | `message_id`, `body_format` (text / html / both), `max_body_chars` | P0 |
| `get_attachment` | Attachment content | `message_id`, `attachment_id`, `mode` (text / link / base64), `max_bytes` | P0 |
| `create_draft` | New, reply or forward draft in the real mailbox | `account_id`, `to`, `cc`, `bcc`, `subject`, `body_text`, `body_html`, `attachments`, `reply_to_message_id`, `forward_message_id` | P1 |
| `send_draft` | Send a draft after Telegram approval; `confirm` accounts only | `account_id`, `draft_id` | P1 |

There is no one-step send tool. Every send is a draft first.

## Normalized message

`message_id`, `thread_id`, `account_id`, `folder`, `from`, `to[]`, `cc[]`, `date` (ISO 8601 UTC), `subject`, `snippet`, `body_text`, `body_html?`, `attachments[]` (`attachment_id`, `filename`, `mime_type`, `size_bytes`, `is_inline`), `flags` (read, flagged), `untrusted: true`.

## Attachment input

One of:

- `{ filename, mime_type, content_base64 }` — small files only
- `{ file_ref }` — a file already in the file store
- `{ source_message_id, attachment_id }` — reuse an attachment without passing bytes through the model

## Errors

`auth_expired`, `not_found`, `rate_limited`, `too_large`, `policy_blocked`, `provider_error`, `not_implemented`.
