# Quick Action: Group Invite Link (`/invite`)

Fetch or revoke/regenerate the invite link for the current WhatsApp group.

## Launch Syntax
`/invite mode="invite_code"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `mode` (optional; default: "invite_code"): invite_code (default) or revoke_invite.

```json quick-action
{
  "slug": "invite",
  "command": "/invite",
  "title": "Group Invite Link",
  "description": "Fetch or revoke/regenerate the invite link for the current WhatsApp group.",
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
      "default": "invite_code",
      "description": "invite_code (default) or revoke_invite."
    }
  ],
  "steps": [
    {
      "alias": "invite",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "{{mode|invite_code}}"
      }
    }
  ]
}
```
