# Quick Action: Update Group Description (`/gdesc`)

Set or replace the description/rules of the current WhatsApp group.

## Launch Syntax
`/gdesc description=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `description` (required): New group description text.

```json quick-action
{
  "slug": "gdesc",
  "command": "/gdesc",
  "title": "Update Group Description",
  "description": "Set or replace the description/rules of the current WhatsApp group.",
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
  "parameters": [
    {
      "name": "description",
      "required": true,
      "description": "New group description text."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "description",
        "description": "{{description}}"
      }
    }
  ]
}
```
