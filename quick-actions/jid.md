# Quick Action: Resolve WhatsApp JID & LID (`/jid`)

Resolve a phone number, LID, wa.me URL, group invite link, or current chat into canonical WhatsApp JID and LID identifiers.

## Launch Syntax
`/jid target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:resolve_jid`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `target` (optional): Phone number, LID, wa.me URL, or group invite URL (defaults to current chat).

```json quick-action
{
  "slug": "jid",
  "command": "/jid",
  "title": "Resolve WhatsApp JID & LID",
  "description": "Resolve a phone number, LID, wa.me URL, group invite link, or current chat into canonical WhatsApp JID and LID identifiers.",
  "combines": {
    "tools": [
      "whatsapp_operation:resolve_jid"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "description": "Phone number, LID, wa.me URL, or group invite URL (defaults to current chat)."
    }
  ],
  "steps": [
    {
      "alias": "resolved",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "resolve_jid",
        "query": "{{target}}",
        "jid": "{{chatId}}"
      }
    }
  ]
}
```
