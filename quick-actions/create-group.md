# Quick Action: Create WhatsApp Group (`/create-group`)

Create a new WhatsApp group with a subject and optional initial participant phone numbers.

## Launch Syntax
`/create-group subject=<required> members=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_create`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `subject` (required): New WhatsApp group subject/name.
- `members` (optional): Optional comma-separated phone numbers/JIDs to invite.

```json quick-action
{
  "slug": "create-group",
  "command": "/create-group",
  "title": "Create WhatsApp Group",
  "description": "Create a new WhatsApp group with a subject and optional initial participant phone numbers.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_create"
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
      "description": "New WhatsApp group subject/name."
    },
    {
      "name": "members",
      "required": false,
      "description": "Optional comma-separated phone numbers/JIDs to invite."
    }
  ],
  "steps": [
    {
      "alias": "created",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_create",
        "subject": "{{subject}}",
        "numbers": "{{members}}"
      }
    }
  ]
}
```
