# Quick Action: Demote Group Admin (`/demote`)

Demote one or more group admins back to regular members in the current WhatsApp group.

## Launch Syntax
`/demote target=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:group_participants`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `target` (required): Admin phone number(s), @Name, or JID to demote.

```json quick-action
{
  "slug": "demote",
  "command": "/demote",
  "title": "Demote Group Admin",
  "description": "Demote one or more group admins back to regular members in the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_metadata",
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
      "name": "target",
      "required": true,
      "description": "Admin phone number(s), @Name, or JID to demote."
    }
  ],
  "steps": [
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{chatId}}"
      }
    },
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_participants",
        "jid": "{{chatId}}",
        "participantAction": "demote",
        "numbers": [
          "{{target}}"
        ]
      }
    }
  ]
}
```
