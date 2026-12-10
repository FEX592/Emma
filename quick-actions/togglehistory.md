# Quick Action: Toggle Group History Sharing (`/togglehistory`)

Allow or restrict recent group message history visibility for newly added members.

## Launch Syntax
`/togglehistory enabled="true"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `enabled` (optional; default: "true"): true to enable or false to restrict.

```json quick-action
{
  "slug": "togglehistory",
  "command": "/togglehistory",
  "title": "Toggle Group History Sharing",
  "description": "Allow or restrict recent group message history visibility for newly added members.",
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
      "name": "enabled",
      "required": false,
      "default": "true",
      "description": "true to enable or false to restrict."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "history",
        "enabled": "{{enabled|true}}"
      }
    }
  ]
}
```
