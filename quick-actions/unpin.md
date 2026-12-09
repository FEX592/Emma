# Quick Action: Unpin Message in Chat (`/unpin`)

Unpin a quoted or recent message in the current WhatsApp chat.

## Launch Syntax
`/unpin target="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:pin_message`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`, `sockets/bailey/chat-state.md`

## Parameters
- `target` (optional; default: "quoted"): Message selector: quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "unpin",
  "command": "/unpin",
  "title": "Unpin Message in Chat",
  "description": "Unpin a quoted or recent message in the current WhatsApp chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:pin_message"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md",
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Message selector: quoted (default), latest, or messageId."
    }
  ],
  "steps": [
    {
      "alias": "unpinned",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pin_message",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}",
        "unpin": true
      }
    }
  ]
}
```
