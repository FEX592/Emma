# Quick Action: Join Group via Invite Link (`/join-group`)

Join a WhatsApp group using a group invite code or chat.whatsapp.com URL.

## Launch Syntax
`/join-group invite=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_join`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `invite` (required): WhatsApp group invite code or chat.whatsapp.com URL.

```json quick-action
{
  "slug": "join-group",
  "command": "/join-group",
  "title": "Join Group via Invite Link",
  "description": "Join a WhatsApp group using a group invite code or chat.whatsapp.com URL.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_join"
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
      "alias": "joined",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_join",
        "inviteCode": "{{invite}}"
      }
    }
  ]
}
```
