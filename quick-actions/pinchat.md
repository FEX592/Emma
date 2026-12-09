# Quick Action: Pin or Unpin Chat (`/pinchat`)

Pin or unpin the current WhatsApp chat thread via app state chatModify.

## Launch Syntax
`/pinchat mode="pin"`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_modify`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `mode` (optional; default: "pin"): pin (default) or unpin.

```json quick-action
{
  "slug": "pinchat",
  "command": "/pinchat",
  "title": "Pin or Unpin Chat",
  "description": "Pin or unpin the current WhatsApp chat thread via app state chatModify.",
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
      "name": "mode",
      "required": false,
      "default": "pin",
      "description": "pin (default) or unpin."
    }
  ],
  "steps": [
    {
      "alias": "modified",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_modify",
        "jid": "{{chatId}}",
        "chatAction": "{{mode|pin}}"
      }
    }
  ]
}
```
