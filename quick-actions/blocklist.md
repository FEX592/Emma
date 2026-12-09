# Quick Action: List Blocked Contacts (`/blocklist`)

Fetch EMMA's WhatsApp blocklist.

## Launch Syntax
`/blocklist`

## Combines
- **Tools / Operations**: `whatsapp_operation:blocklist`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "blocklist",
  "command": "/blocklist",
  "title": "List Blocked Contacts",
  "description": "Fetch EMMA's WhatsApp blocklist.",
  "combines": {
    "tools": [
      "whatsapp_operation:blocklist"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "list",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "blocklist"
      }
    }
  ]
}
```
