# Quick Action: Delete / Revoke Message (`/delmsg`)

Delete/revoke a quoted or recent message in the current WhatsApp chat.

## Launch Syntax
`/delmsg target="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:delete_message`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `target` (optional; default: "quoted"): Message selector: quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "delmsg",
  "command": "/delmsg",
  "title": "Delete / Revoke Message",
  "description": "Delete/revoke a quoted or recent message in the current WhatsApp chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:delete_message"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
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
      "alias": "deleted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "delete_message",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}"
      }
    }
  ]
}
```
