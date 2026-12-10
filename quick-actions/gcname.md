# Quick Action: Update Group Subject (`/gcname`)

Rename the current WhatsApp group subject/title.

## Launch Syntax
`/gcname subject=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `subject` (required): New group subject/title.

```json quick-action
{
  "slug": "gcname",
  "command": "/gcname",
  "title": "Update Group Subject",
  "description": "Rename the current WhatsApp group subject/title.",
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
      "name": "subject",
      "required": true,
      "description": "New group subject/title."
    }
  ],
  "steps": [
    {
      "alias": "renamed",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "subject",
        "subject": "{{subject}}"
      }
    }
  ]
}
```
