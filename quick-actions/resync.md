# Quick Action: Resync WhatsApp App State (`/resync`)

Trigger an incremental WhatsApp app-state sync across regular and critical block collections.

## Launch Syntax
`/resync`

## Combines
- **Tools / Operations**: `whatsapp_operation:account_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "resync",
  "command": "/resync",
  "title": "Resync WhatsApp App State",
  "description": "Trigger an incremental WhatsApp app-state sync across regular and critical block collections.",
  "combines": {
    "tools": [
      "whatsapp_operation:account_action"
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
      "alias": "synced",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "account_action",
        "action": "resync"
      }
    }
  ]
}
```
