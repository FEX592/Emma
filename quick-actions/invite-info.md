# Quick Action: Inspect Group Invite Link (`/invite-info`)

Look up group subject, size, and details from a WhatsApp group invite code or URL without joining.

## Launch Syntax
`/invite-info invite=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_invite_info`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `invite` (required): WhatsApp group invite code or chat.whatsapp.com URL.

```json quick-action
{
  "slug": "invite-info",
  "command": "/invite-info",
  "title": "Inspect Group Invite Link",
  "description": "Look up group subject, size, and details from a WhatsApp group invite code or URL without joining.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_invite_info"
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
      "name": "invite",
      "required": true,
      "description": "WhatsApp group invite code or chat.whatsapp.com URL."
    }
  ],
  "steps": [
    {
      "alias": "info",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_invite_info",
        "inviteCode": "{{invite}}"
      }
    }
  ]
}
```
