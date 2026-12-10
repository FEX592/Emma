# Quick Action: Set Group Member Tag (`/membertag`)

Set or clear EMMA's custom member label tag inside the current WhatsApp group.

## Launch Syntax
`/membertag label=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `label` (optional): Member label (up to 30 chars); omit to clear.

```json quick-action
{
  "slug": "membertag",
  "command": "/membertag",
  "title": "Set Group Member Tag",
  "description": "Set or clear EMMA's custom member label tag inside the current WhatsApp group.",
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
      "name": "label",
      "required": false,
      "description": "Member label (up to 30 chars); omit to clear."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "member_label",
        "label": "{{label|}}"
      }
    }
  ]
}
```
