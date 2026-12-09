# Quick Action: Add Group Member (`/add-member`)

Add one or more phone numbers or JIDs to the current WhatsApp group.

## Launch Syntax
`/add-member numbers=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_participants`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `numbers` (required): Phone number(s) with country code (space or comma separated).

```json quick-action
{
  "slug": "add-member",
  "command": "/add-member",
  "title": "Add Group Member",
  "description": "Add one or more phone numbers or JIDs to the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_participants"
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
      "name": "numbers",
      "required": true,
      "description": "Phone number(s) with country code (space or comma separated)."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_participants",
        "jid": "{{chatId}}",
        "participantAction": "add",
        "numbers": [
          "{{numbers}}"
        ]
      }
    }
  ]
}
```
