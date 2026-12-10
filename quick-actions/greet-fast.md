# Quick Action: Fast Group Welcome (`/greet-fast`)

React fast without AI loop

## Launch Syntax
`/greet-fast emoji="👋"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_text`

## Parameters
- `emoji` (optional; default: "👋"): Reusable runtime parameter.

```json quick-action
{
  "slug": "greet-fast",
  "command": "/greet-fast",
  "title": "Fast Group Welcome",
  "description": "React fast without AI loop",
  "combines": {
    "tools": [
      "whatsapp_operation:send_text"
    ],
    "skills": [],
    "sockets": []
  },
  "parameters": [
    {
      "name": "emoji",
      "required": false,
      "default": "👋",
      "description": ""
    }
  ],
  "steps": [
    {
      "alias": "react",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{chatId}}",
        "text": "Welcome {{actorNumber}} {{emoji}}"
      }
    }
  ]
}
```
