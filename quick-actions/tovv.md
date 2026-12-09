# Quick Action: Resend Media as View-Once (`/tovv`)

Pull a quoted or recent inbound media item and resend it with view-once enabled.

## Launch Syntax
`/tovv target="quoted" caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:send_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`, `sockets/bailey/messages-send.md`

## Parameters
- `target` (optional; default: "quoted"): Media selector: quoted (default), latest, or messageId.
- `caption` (optional): Optional caption for the view-once media.

```json quick-action
{
  "slug": "tovv",
  "command": "/tovv",
  "title": "Resend Media as View-Once",
  "description": "Pull a quoted or recent inbound media item and resend it with view-once enabled.",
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
      "description": "Optional caption for the view-once media."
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
        "viewOnce": true,
        "caption": "{{caption}}"
      }
    }
  ]
}
```
