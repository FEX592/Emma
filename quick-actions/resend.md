# Quick Action: Resend Media to Current Chat (`/resend`)

Pull a quoted or recent inbound media file and resend it cleanly in the current chat.

## Launch Syntax
`/resend target="quoted" caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:send_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`, `sockets/bailey/messages-send.md`

## Parameters
- `target` (optional; default: "quoted"): Media selector: quoted (default), latest, or messageId.
- `caption` (optional): Optional caption for the resent media.

```json quick-action
{
  "slug": "resend",
  "command": "/resend",
  "title": "Resend Media to Current Chat",
  "description": "Pull a quoted or recent inbound media file and resend it cleanly in the current chat.",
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
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Media selector: quoted (default), latest, or messageId."
    },
    {
      "name": "caption",
      "required": false,
      "description": "Optional caption for the resent media."
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{target|quoted}}"
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_media",
        "jid": "{{chatId}}",
        "path": "{{steps.media.path}}",
        "caption": "{{caption}}"
      }
    }
  ]
}
```
