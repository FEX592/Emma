# Quick Action: Create Advanced WhatsApp Poll (`/addpoll`)

Create a native WhatsApp poll supporting quiz correctAnswer, hideVoter, canAddOption, or expiry duration.

## Launch Syntax
`/addpoll question=<required> options=<required> selectableCount="1" correctAnswer=<optional> pollType=<optional> duration=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_poll`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `question` (required): Poll question text.
- `options` (required): Choices separated by | or commas (e.g. "A|B|C").
- `selectableCount` (optional; default: "1"): Max choices per voter (default 1).
- `correctAnswer` (optional): Quiz answer text or 1-based option index.
- `pollType` (optional): Optional pollType string/number (e.g. quiz).
- `duration` (optional): Optional poll expiry duration (e.g. 24h, 7d).

```json quick-action
{
  "slug": "addpoll",
  "command": "/addpoll",
  "title": "Create Advanced WhatsApp Poll",
  "description": "Create a native WhatsApp poll supporting quiz correctAnswer, hideVoter, canAddOption, or expiry duration.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_poll"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "question",
      "required": true,
      "description": "Poll question text."
    },
    {
      "name": "options",
      "required": true,
      "description": "Choices separated by | or commas (e.g. \"A|B|C\")."
    },
    {
      "name": "selectableCount",
      "required": false,
      "default": "1",
      "description": "Max choices per voter (default 1)."
    },
    {
      "name": "correctAnswer",
      "required": false,
      "description": "Quiz answer text or 1-based option index."
    },
    {
      "name": "pollType",
      "required": false,
      "description": "Optional pollType string/number (e.g. quiz)."
    },
    {
      "name": "duration",
      "required": false,
      "description": "Optional poll expiry duration (e.g. 24h, 7d)."
    }
  ],
  "steps": [
    {
      "alias": "poll",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_poll",
        "jid": "{{chatId}}",
        "question": "{{question}}",
        "options": "{{options}}",
        "selectableCount": "{{selectableCount|1}}",
        "correctAnswer": "{{correctAnswer|}}",
        "pollType": "{{pollType|}}",
        "duration": "{{duration|}}",
        "hideVoter": "{{hideVoter|}}",
        "canAddOption": "{{canAddOption|}}"
      }
    }
  ]
}
```
