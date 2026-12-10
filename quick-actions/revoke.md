# Quick Action: Revoke Group Invite Link (`/revoke`)

Revoke the current WhatsApp group invite code and generate a fresh link.

## Launch Syntax
`/revoke`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "revoke",
  "command": "/revoke",
  "title": "Revoke Group Invite Link",
  "description": "Revoke the current WhatsApp group invite code and generate a fresh link.",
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
  "parameters": [],
  "steps": [
    {
      "alias": "revoked",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "revoke_invite"
      }
    }
  ]
}
```
