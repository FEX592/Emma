# Quick Action: Manage Chat Color Themes (`/theme`)

List available WhatsApp color schemes or apply a chat color theme to the current DM or group.

## Launch Syntax
`/theme theme=<optional> action=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_customize`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `theme` (optional): Theme name (e.g. emerald, pink, royal-blue, purple, list); omit to list themes.
- `action` (optional): Optional override action (list, theme).

```json quick-action
{
  "slug": "theme",
  "command": "/theme",
  "title": "Manage Chat Color Themes",
  "description": "List available WhatsApp color schemes or apply a chat color theme to the current DM or group.",
  "combines": {
    "tools": [
      "whatsapp_operation:chat_customize"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "theme",
      "required": false,
      "description": "Theme name (e.g. emerald, pink, royal-blue, purple, list); omit to list themes."
    },
    {
      "name": "action",
      "required": false,
      "description": "Optional override action (list, theme)."
    }
  ],
  "steps": [
    {
      "alias": "themed",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_customize",
        "jid": "{{chatId}}",
        "theme": "{{theme|}}",
        "action": "{{action|}}"
      }
    }
  ]
}
```
