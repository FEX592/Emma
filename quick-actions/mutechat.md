# Quick Action: Mute or Unmute Chat (`/mutechat`)

Mute notifications for the current WhatsApp chat for a duration (e.g. 8h, 7d) or unmute with off.

## Launch Syntax
`/mutechat duration="8h"`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_modify`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `duration` (optional; default: "8h"): Mute duration (8h, 1d, 7d) or off to unmute.

```json quick-action
{
  "slug": "mutechat",
  "command": "/mutechat",
  "title": "Mute or Unmute Chat",
  "description": "Mute notifications for the current WhatsApp chat for a duration (e.g. 8h, 7d) or unmute with off.",
  "combines": {
    "tools": [
      "whatsapp_operation:chat_modify"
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
      "name": "duration",
      "required": false,
      "default": "8h",
      "description": "Mute duration (8h, 1d, 7d) or off to unmute."
    }
  ],
  "steps": [
    {
      "alias": "muted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_modify",
        "jid": "{{chatId}}",
        "chatAction": "mute",
        "duration": "{{duration|8h}}"
      }
    }
  ]
}
```
