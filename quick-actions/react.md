# Quick Action: React to Message (`/react`)

Send (or clear with emoji="") a reaction emoji on a quoted or recent WhatsApp message.

## Launch Syntax
`/react emoji="👍" target="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:react`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`, `sockets/bailey/message-replies.md`

## Parameters
- `emoji` (optional; default: "👍"): Reaction emoji (pass emoji="" to clear).
- `target` (optional; default: "quoted"): Message selector: quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "react",
  "command": "/react",
  "title": "React to Message",
  "description": "Send (or clear with emoji=\"\") a reaction emoji on a quoted or recent WhatsApp message.",
  "combines": {
    "tools": [
      "whatsapp_operation:react"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md",
      "sockets/bailey/message-replies.md"
    ]
  },
  "parameters": [
    {
      "name": "emoji",
      "required": false,
      "default": "👍",
      "description": "Reaction emoji (pass emoji=\"\" to clear)."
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
      "alias": "reacted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "react",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}",
        "emoji": "{{emoji}}"
      }
    }
  ]
}
```
