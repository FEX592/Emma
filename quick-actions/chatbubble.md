# Quick Action: Customize Chat Bubble Color (`/chatbubble`)

Apply a solid hex or 0xAARRGGBB bubble color theme in the current WhatsApp chat.

## Launch Syntax
`/chatbubble bubble=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_customize`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `bubble` (required): Hex color (e.g. #1A73E8) or 0xAARRGGBB value.

```json quick-action
{
  "slug": "chatbubble",
  "command": "/chatbubble",
  "title": "Customize Chat Bubble Color",
  "description": "Apply a solid hex or 0xAARRGGBB bubble color theme in the current WhatsApp chat.",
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
      "name": "bubble",
      "required": true,
      "description": "Hex color (e.g. #1A73E8) or 0xAARRGGBB value."
    }
  ],
  "steps": [
    {
      "alias": "bubbled",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_customize",
        "action": "bubble",
        "jid": "{{chatId}}",
        "bubble": "{{bubble}}"
      }
    }
  ]
}
```
