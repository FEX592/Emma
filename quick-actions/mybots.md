# Quick Action: List WhatsApp AI Bots (`/mybots`)

Fetch available WhatsApp Meta AI bots and character profiles exposed on your account.

## Launch Syntax
`/mybots`

## Combines
- **Tools / Operations**: `whatsapp_operation:ai_group`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "mybots",
  "command": "/mybots",
  "title": "List WhatsApp AI Bots",
  "description": "Fetch available WhatsApp Meta AI bots and character profiles exposed on your account.",
  "combines": {
    "tools": [
      "whatsapp_operation:ai_group"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "bots",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "ai_group",
        "action": "bots_list"
      }
    }
  ]
}
```
