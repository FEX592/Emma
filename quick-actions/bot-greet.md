# Quick Action: Standalone Bot Greet (`/bot-greet`)

Standalone quick greeting without AgentRuntime.

## Launch Syntax
`/bot-greet target="friend"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_text`

## Parameters
- `target` (optional; default: "friend"): Recipient name

```json quick-action
{
  "slug": "bot-greet",
  "command": "/bot-greet",
  "title": "Standalone Bot Greet",
  "description": "Standalone quick greeting without AgentRuntime.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_text"
    ],
    "skills": [],
    "sockets": []
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "friend",
      "description": "Recipient name"
    }
  ],
  "steps": [
    {
      "alias": "say",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{chatId}}",
        "text": "Yo {{target|friend}}!"
      }
    }
  ]
}
```
