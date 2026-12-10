# Quick Action: Forward Message or Media (`/forward`)

Forward a quoted/latest message (or fallback text) natively to a target phone number, JID, group link, or channel.

## Launch Syntax
`/forward target=<required> messageId="quoted" text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:forward_message`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `target` (required): Destination phone number, JID, group invite URL, or channel URL.
- `messageId` (optional; default: "quoted"): quoted (default), latest, or specific messageId.
- `text` (optional): Fallback text to send as forwarded if no cached message matches.

```json quick-action
{
  "slug": "forward",
  "command": "/forward",
  "title": "Forward Message or Media",
  "description": "Forward a quoted/latest message (or fallback text) natively to a target phone number, JID, group link, or channel.",
  "combines": {
    "tools": [
      "whatsapp_operation:forward_message"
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
      "name": "target",
      "required": true,
      "description": "Destination phone number, JID, group invite URL, or channel URL."
    },
    {
      "name": "messageId",
      "required": false,
      "default": "quoted",
      "description": "quoted (default), latest, or specific messageId."
    },
    {
      "name": "text",
      "required": false,
      "description": "Fallback text to send as forwarded if no cached message matches."
    }
  ],
  "steps": [
    {
      "alias": "forwarded",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "forward_message",
        "jid": "{{chatId}}",
        "target": "{{target}}",
        "messageId": "{{messageId|quoted}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
