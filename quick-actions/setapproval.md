# Quick Action: Toggle Group Join Approval (`/setapproval`)

Turn admin join approval on or off for the current WhatsApp group.

## Launch Syntax
`/setapproval mode="on"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `mode` (optional; default: "on"): on (default) or off.

```json quick-action
{
  "slug": "setapproval",
  "command": "/setapproval",
  "title": "Toggle Group Join Approval",
  "description": "Turn admin join approval on or off for the current WhatsApp group.",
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
      "default": "on",
      "description": "on (default) or off."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "approval_mode",
        "setting": "{{mode|on}}"
      }
    }
  ]
}
```
