# Quick Action: Group Chat Status (`/gcstatus`)

Inspect or update WhatsApp Group Chat status and settings (such as announcement-only mode, locked/unlocked status, description, participant count, and metadata) in one shot.

## Launch Syntax
`/gcstatus group=<optional> setting=<optional> subject=<optional> description=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:find_group`, `whatsapp_operation:group_metadata`, `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `group` (optional): Target WhatsApp group name. If omitted, uses the current group chat.
- `setting` (optional): Optional group setting update: `announcement`, `not_announcement`, `locked`, or `unlocked`.
- `subject` (optional): Optional new group subject.
- `description` (optional): Optional new group description.

```json quick-action
{
  "slug": "gcstatus",
  "command": "/gcstatus",
  "title": "Group Chat Status & Settings",
  "description": "Inspect or update WhatsApp group chat status, settings, announcement mode, and metadata in one shot.",
  "combines": {
    "tools": [
      "whatsapp_operation:find_group",
      "whatsapp_operation:group_metadata",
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
      "name": "group",
      "required": false,
      "description": "Target WhatsApp group name. Defaults to current chat."
    },
    {
      "name": "setting",
      "required": false,
      "description": "Optional setting update: announcement, not_announcement, locked, unlocked."
    },
    {
      "name": "subject",
      "required": false,
      "description": "Optional new subject for the group."
    },
    {
      "name": "description",
      "required": false,
      "description": "Optional new description for the group."
    }
  ],
  "steps": [
    {
      "alias": "groupLookup",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "find_group",
        "query": "{{group}}",
        "limit": 1
      }
    },
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{steps.groupLookup.matches.0.id || chatId}}"
      }
    }
  ]
}
```
