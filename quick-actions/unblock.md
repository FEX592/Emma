# Quick Action: Unblock WhatsApp Contact (`/unblock`)

Unblock a WhatsApp user by phone number/JID or unblock the current DM chat contact.

## Launch Syntax
`/unblock target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:unblock_contact`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `target` (optional): Phone number or JID to unblock (defaults to current DM chat).

```json quick-action
{
  "slug": "unblock",
  "command": "/unblock",
  "title": "Unblock WhatsApp Contact",
  "description": "Unblock a WhatsApp user by phone number/JID or unblock the current DM chat contact.",
  "combines": {
    "tools": [
      "whatsapp_operation:unblock_contact"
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
      "description": "Phone number or JID to unblock (defaults to current DM chat)."
    }
  ],
  "steps": [
    {
      "alias": "unblocked",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "unblock_contact",
        "jid": "{{target}}"
      }
    }
  ]
}
```
