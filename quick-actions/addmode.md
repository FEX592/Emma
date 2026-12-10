# Quick Action: Set Group Member-Add Mode (`/addmode`)

Configure whether only admins (admin_add) or all members (all_member_add) can add participants.

## Launch Syntax
`/addmode mode="admin_add"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `mode` (optional; default: "admin_add"): admin_add (default) or all_member_add.

```json quick-action
{
  "slug": "addmode",
  "command": "/addmode",
  "title": "Set Group Member-Add Mode",
  "description": "Configure whether only admins (admin_add) or all members (all_member_add) can add participants.",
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
      "name": "mode",
      "required": false,
      "default": "admin_add",
      "description": "admin_add (default) or all_member_add."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "member_add_mode",
        "setting": "{{mode|admin_add}}"
      }
    }
  ]
}
```
