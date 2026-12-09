# Quick Action: Remove Group Member (`/kick`)

Remove one or more participants from the current WhatsApp group.

## Launch Syntax
`/kick target=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:group_participants`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `target` (required): Participant phone number(s), @Name, or JID to remove.

```json quick-action
{
  "slug": "kick",
  "command": "/kick",
  "title": "Remove Group Member",
  "description": "Remove one or more participants from the current WhatsApp group.",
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
      "description": "Participant phone number(s), @Name, or JID to remove."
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
        "participantAction": "remove",
        "numbers": [
          "{{target}}"
        ]
      }
    }
  ]
}
```
