# Quick Action: Unlock View-Once Media (`/unlock-viewonce`)

Pull a view-once image/video from a quoted or recent message and resend it as a regular file in the same chat.

## Launch Syntax
`/unlock-viewonce target="quoted" kind=<optional> caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:send_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`, `sockets/bailey/message-replies.md`

## Parameters
- `target` (optional; default: "quoted"): Media selector: quoted (default), latest, current, or messageId
- `kind` (optional): Optional media kind filter: image, video, audio, document, sticker
- `caption` (optional): Optional caption for the resent file

```json quick-action
{
  "slug": "unlock-viewonce",
  "command": "/unlock-viewonce",
  "title": "Unlock View-Once Media",
  "description": "Pull a view-once image/video from a quoted or recent message and resend it as a regular file in the same chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:send_media"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/media.md",
      "sockets/bailey/message-replies.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Media selector: quoted (default), latest, current, or messageId"
    },
    {
      "name": "kind",
      "required": false,
      "description": "Optional media kind filter: image, video, audio, document, sticker"
    },
    {
      "name": "caption",
      "required": false,
      "description": "Optional caption for the resent file"
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}",
        "kind": "{{kind}}"
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_media",
        "jid": "{{chatId}}",
        "path": "{{steps.media.path}}",
        "caption": "{{caption|Here's the view-once media as a regular file 💅}}"
      }
    }
  ]
}
```
