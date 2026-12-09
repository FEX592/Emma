# Quick Action: Pin Message in Chat (`/pin`)

Pin a quoted or recent message in the current WhatsApp chat for a configured duration (default 7d).

## Launch Syntax
`/pin duration="7d" target="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:pin_message`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`, `sockets/bailey/chat-state.md`

## Parameters
- `duration` (optional; default: "7d"): Pin duration: 24h, 7d (default), or 30d.
- `target` (optional; default: "quoted"): Message selector: quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "pin",
  "command": "/pin",
  "title": "Pin Message in Chat",
  "description": "Pin a quoted or recent message in the current WhatsApp chat for a configured duration (default 7d).",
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
      "name": "duration",
      "required": false,
      "default": "7d",
      "description": "Pin duration: 24h, 7d (default), or 30d."
    },
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Message selector: quoted (default), latest, or messageId."
    }
  ],
  "steps": [
    {
      "alias": "pinned",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pin_message",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}",
        "duration": "{{duration|7d}}"
      }
    }
  ]
}
```
