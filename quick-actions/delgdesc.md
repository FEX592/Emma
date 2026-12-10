# Quick Action: Clear Group Description (`/delgdesc`)

Remove the description from the current WhatsApp group.

## Launch Syntax
`/delgdesc`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "delgdesc",
  "command": "/delgdesc",
  "title": "Clear Group Description",
  "description": "Remove the description from the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_update"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "cleared",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "description",
        "description": ""
      }
    }
  ]
}
```
