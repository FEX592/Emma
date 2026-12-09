# Quick Action: Hidden Group Tag (Silent Ping) (`/hidetag`)

Notify every member of the current WhatsApp group silently via native mentions without printing @handles in the message text.

## Launch Syntax
`/hidetag message="Attention everyone"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:send_text`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/mentions.md`

## Parameters
- `message` (optional; default: "Attention everyone"): Message text to deliver with hidden @everyone notifications.

```json quick-action
{
  "slug": "hidetag",
  "command": "/hidetag",
  "title": "Hidden Group Tag (Silent Ping)",
  "description": "Notify every member of the current WhatsApp group silently via native mentions without printing @handles in the message text.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_metadata",
      "whatsapp_operation:send_text"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/mentions.md"
    ]
  },
  "parameters": [
    {
      "name": "message",
      "required": false,
      "default": "Attention everyone",
      "description": "Message text to deliver with hidden @everyone notifications."
    }
  ],
  "steps": [
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{chatId}}"
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{chatId}}",
        "text": "{{message|Attention everyone}}",
        "mentions": [
          "@all"
        ],
        "hidetag": true,
        "quotedMessageId": "{{quotedMessageId|}}"
      }
    }
  ]
}
```
