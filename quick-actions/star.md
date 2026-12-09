# Quick Action: Star or Unstar Message (`/star`)

Star or unstar a quoted or recent WhatsApp message.

## Launch Syntax
`/star target="quoted" mode="star"`

## Combines
- **Tools / Operations**: `whatsapp_operation:star_message`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `target` (optional; default: "quoted"): Message selector: quoted (default), latest, or messageId.
- `mode` (optional; default: "star"): star (default) or unstar.

```json quick-action
{
  "slug": "star",
  "command": "/star",
  "title": "Star or Unstar Message",
  "description": "Star or unstar a quoted or recent WhatsApp message.",
  "combines": {
    "tools": [
      "whatsapp_operation:star_message"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Message selector: quoted (default), latest, or messageId."
    },
    {
      "name": "mode",
      "required": false,
      "default": "star",
      "description": "star (default) or unstar."
    }
  ],
  "steps": [
    {
      "alias": "starred",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "star_message",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}",
        "action": "{{mode|star}}"
      }
    }
  ]
}
```
