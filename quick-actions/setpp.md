# Quick Action: Set Own Profile Picture (`/setpp`)

Pull a quoted or recent inbound image and set it as EMMA's own WhatsApp profile picture (optional HD mode).

## Launch Syntax
`/setpp target="quoted" hd="false"`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:set_profile_picture`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`, `sockets/bailey/media.md`

## Parameters
- `target` (optional; default: "quoted"): Image selector: quoted (default), latest, or messageId.
- `hd` (optional; default: "false"): Set to true for full HD profile picture upload.

```json quick-action
{
  "slug": "setpp",
  "command": "/setpp",
  "title": "Set Own Profile Picture",
  "description": "Pull a quoted or recent inbound image and set it as EMMA's own WhatsApp profile picture (optional HD mode).",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:set_profile_picture"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md",
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "quoted",
      "description": "Image selector: quoted (default), latest, or messageId."
    },
    {
      "name": "hd",
      "required": false,
      "default": "false",
      "description": "Set to true for full HD profile picture upload."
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
        "kind": "image"
      }
    },
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "set_profile_picture",
        "jid": "self",
        "path": "{{steps.media.path}}",
        "hd": "{{hd|false}}"
      }
    }
  ]
}
```
