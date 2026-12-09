# Quick Action: Post WhatsApp Story Status (`/poststory`)

Post a WhatsApp text/background or quoted-media Story update to status@broadcast.

## Launch Syntax
`/poststory text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:status_post`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`, `sockets/bailey/messages-send.md`

## Parameters
- `text` (optional): Status text (or caption when quoting media or passing mediaTarget=latest).

```json quick-action
{
  "slug": "poststory",
  "command": "/poststory",
  "title": "Post WhatsApp Story Status",
  "description": "Post a WhatsApp text/background or quoted-media Story update to status@broadcast.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:status_post"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/media.md",
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "text",
      "required": false,
      "description": "Status text (or caption when quoting media or passing mediaTarget=latest)."
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{mediaTarget|quoted_only}}"
      }
    },
    {
      "alias": "posted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "status_post",
        "path": "{{steps.media.path|}}",
        "text": "{{text|}}",
        "backgroundColor": "{{backgroundColor|}}"
      }
    }
  ]
}
```
