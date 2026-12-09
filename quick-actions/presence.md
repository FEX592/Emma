# Quick Action: Send Chat Presence (`/presence`)

Update live WhatsApp chat presence state (composing, recording, available, unavailable, paused).

## Launch Syntax
`/presence state="composing"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_presence`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `state` (optional; default: "composing"): composing (default), recording, available, unavailable, or paused.

```json quick-action
{
  "slug": "presence",
  "command": "/presence",
  "title": "Send Chat Presence",
  "description": "Update live WhatsApp chat presence state (composing, recording, available, unavailable, paused).",
  "combines": {
    "tools": [
      "whatsapp_operation:send_presence"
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
      "name": "state",
      "required": false,
      "default": "composing",
      "description": "composing (default), recording, available, unavailable, or paused."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_presence",
        "jid": "{{chatId}}",
        "state": "{{state|composing}}"
      }
    }
  ]
}
```
