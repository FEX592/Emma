# Quick Action: Send Sticker Reaction (`/sreact`)

Relay a quoted sticker or Lottie sticker as a native WhatsApp sticker reaction.

## Launch Syntax
`/sreact messageId="quoted" count="1"`

## Combines
- **Tools / Operations**: `whatsapp_operation:sticker_react`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `messageId` (optional; default: "quoted"): quoted (default), latest, or messageId of the sticker.
- `count` (optional; default: "1"): Number of sticker reactions to send (1-10).

```json quick-action
{
  "slug": "sreact",
  "command": "/sreact",
  "title": "Send Sticker Reaction",
  "description": "Relay a quoted sticker or Lottie sticker as a native WhatsApp sticker reaction.",
  "combines": {
    "tools": [
      "whatsapp_operation:sticker_react"
    ],
    "skills": [
      "skills/whatsapp-media-retrieval.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "messageId",
      "required": false,
      "default": "quoted",
      "description": "quoted (default), latest, or messageId of the sticker."
    },
    {
      "name": "count",
      "required": false,
      "default": "1",
      "description": "Number of sticker reactions to send (1-10)."
    }
  ],
  "steps": [
    {
      "alias": "reacted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "sticker_react",
        "action": "send",
        "jid": "{{chatId}}",
        "messageId": "{{messageId|quoted}}",
        "count": "{{count|1}}"
      }
    }
  ]
}
```
