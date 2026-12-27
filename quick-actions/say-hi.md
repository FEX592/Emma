# Quick Action: Say Hi (`/say-hi`)

Sends a greeting via whatsapp_operation.

## Launch Syntax
`/say-hi target="current" note="Hello!"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_text`

## Parameters
- `target` (optional; default: "current"): Destination chat
- `note` (optional; default: "Hello!"): Greeting text

```json quick-action
{
  "slug": "say-hi",
  "command": "/say-hi",
  "title": "Say Hi",
  "description": "Sends a greeting via whatsapp_operation.",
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
      "default": "current",
      "description": "Destination chat"
    },
    {
      "name": "note",
      "required": false,
      "default": "Hello!",
      "description": "Greeting text"
    }
  ],
  "steps": [
    {
      "alias": "send",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{target}}",
        "text": "{{note|Hello!}}"
      }
    }
  ]
}
```
