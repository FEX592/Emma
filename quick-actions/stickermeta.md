# Quick Action: Inspect Sticker Metadata (`/stickermeta`)

Extract Lottie/WebP sticker protobuf metadata (hash, dimensions, mimetype, pack flags) from a quoted sticker.

## Launch Syntax
`/stickermeta messageId="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:sticker_react`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/media.md`

## Parameters
- `messageId` (optional; default: "quoted"): quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "stickermeta",
  "command": "/stickermeta",
  "title": "Inspect Sticker Metadata",
  "description": "Extract Lottie/WebP sticker protobuf metadata (hash, dimensions, mimetype, pack flags) from a quoted sticker.",
  "combines": {
    "tools": [
      "whatsapp_operation:sticker_react"
    ],
    "skills": [
      "skills/whatsapp-media-retrieval.md"
    ],
    "sockets": [
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "messageId",
      "required": false,
      "default": "quoted",
      "description": "quoted (default), latest, or messageId."
    }
  ],
  "steps": [
    {
      "alias": "metadata",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "sticker_react",
        "action": "metadata",
        "jid": "{{chatId}}",
        "messageId": "{{messageId|quoted}}"
      }
    }
  ]
}
```
