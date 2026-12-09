# Quick Action: Update Group Settings (`/group-setting`)

Configure WhatsApp group settings in one shot: subject, description, announcement/not_announcement, locked/unlocked, ephemeral, approval_mode, member_add_mode, history, or member_label.

## Launch Syntax
`/group-setting groupAction=<required> value=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `groupAction` (required): Action: setting, subject, description, ephemeral, approval_mode, member_add_mode, history, member_label, invite_code, revoke_invite, or leave.
- `value` (optional): New value (e.g. announcement|locked|unlocked, on|off, all_member_add|admin_add, 1d|7d|off, subject/desc/label text).

```json quick-action
{
  "slug": "group-setting",
  "command": "/group-setting",
  "title": "Update Group Settings",
  "description": "Configure WhatsApp group settings in one shot: subject, description, announcement/not_announcement, locked/unlocked, ephemeral, approval_mode, member_add_mode, history, or member_label.",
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
      "name": "groupAction",
      "required": true,
      "description": "Action: setting, subject, description, ephemeral, approval_mode, member_add_mode, history, member_label, invite_code, revoke_invite, or leave."
    },
    {
      "name": "value",
      "required": false,
      "description": "New value (e.g. announcement|locked|unlocked, on|off, all_member_add|admin_add, 1d|7d|off, subject/desc/label text)."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "{{groupAction}}",
        "setting": "{{value|}}",
        "subject": "{{value|}}",
        "description": "{{value|}}",
        "duration": "{{value|}}",
        "label": "{{value|}}",
        "value": "{{value|}}"
      }
    }
  ]
}
```
