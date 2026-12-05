# Quick Action: Forward Inbound Media (`/forward-media`)

Pull an inbound media file (`latest`, `quoted`, `messageId`, or keyword) and forward it directly to any named group or chat in one shot.

## Launch Syntax
`/forward-media group=<required> target="latest" kind=<optional> caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:find_group`, `whatsapp_operation:send_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`, `sockets/bailey/groups.md`

## Parameters
- `group` (required): Target group name (or phone/JID override) to forward the media to.
- `target` (optional; default: `"latest"`): Media selector (`latest`, `quoted`, `messageId`, or keyword).
- `kind` (optional): Optional media kind filter (`image`, `video`, `audio`, `document`, `sticker`).
- `caption` (optional): Optional caption text sent with the forwarded media.

```json quick-action
{
  "slug": "forward-media",
  "command": "/forward-media",
  "title": "Forward Inbound Media",
  "description": "Pull a recent or quoted inbound media file and forward it to a named WhatsApp group in one shot.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:find_group",
      "whatsapp_operation:send_media"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/media.md",
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [
    {
      "name": "group",
      "required": true,
      "description": "Target WhatsApp group name to look up and send to."
    },
    {
      "name": "target",
      "required": false,
      "default": "latest",
      "description": "Media selector: latest, quoted, or messageId."
    },
    {
      "name": "kind",
      "required": false,
      "description": "Optional media kind: image, video, audio, document, sticker."
    },
    {
      "name": "caption",
      "required": false,
      "description": "Optional caption attached to the forwarded media."
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{target|latest}}",
        "kind": "{{kind}}"
      }
    },
    {
      "alias": "groupLookup",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "find_group",
        "query": "{{group}}",
        "limit": 1
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_media",
        "jid": "{{steps.groupLookup.matches.0.id}}",
        "path": "{{steps.media.path}}",
        "caption": "{{caption}}"
      }
    }
  ]
}
```
