# Quick Action: Promote Group Member (`/promote`)

Promote one or more group members to admin in the current WhatsApp group.

## Launch Syntax
`/promote target=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:group_participants`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `target` (required): Member phone number(s), @Name, or JID to promote (comma-separated for multiple).

```json quick-action
{
  "slug": "promote",
  "command": "/promote",
  "title": "Promote Group Member",
  "description": "Promote one or more group members to admin in the current WhatsApp group.",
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
      "description": "Member phone number(s), @Name, or JID to promote (comma-separated for multiple)."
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
        "participantAction": "promote",
        "numbers": [
          "{{target}}"
        ]
      }
    }
  ]
}
```
