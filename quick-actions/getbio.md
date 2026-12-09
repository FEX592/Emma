# Quick Action: Fetch WhatsApp Bio (`/getbio`)

Fetch WhatsApp About / status bio text for a contact number, JID, or the current chat.

## Launch Syntax
`/getbio target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:fetch_status`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `target` (optional): Optional phone number or JID (defaults to current chat).

```json quick-action
{
  "slug": "getbio",
  "command": "/getbio",
  "title": "Fetch WhatsApp Bio",
  "description": "Fetch WhatsApp About / status bio text for a contact number, JID, or the current chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:fetch_status"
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
      "description": "Optional phone number or JID (defaults to current chat)."
    }
  ],
  "steps": [
    {
      "alias": "statusInfo",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "fetch_status",
        "numbers": "{{target}}",
        "jid": "{{chatId}}"
      }
    }
  ]
}
```
