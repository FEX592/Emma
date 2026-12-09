# Quick Action: Block WhatsApp Contact (`/block`)

Block a WhatsApp user by phone number/JID or block the current DM chat contact.

## Launch Syntax
`/block target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:block_contact`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `target` (optional): Phone number or JID to block (defaults to current DM chat).

```json quick-action
{
  "slug": "block",
  "command": "/block",
  "title": "Block WhatsApp Contact",
  "description": "Block a WhatsApp user by phone number/JID or block the current DM chat contact.",
  "combines": {
    "tools": [
      "whatsapp_operation:block_contact"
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
      "description": "Phone number or JID to block (defaults to current DM chat)."
    }
  ],
  "steps": [
    {
      "alias": "blocked",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "block_contact",
        "jid": "{{target}}"
      }
    }
  ]
}
```
