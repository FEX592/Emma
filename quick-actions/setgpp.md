# Quick Action: Set Group Profile Picture (`/setgpp`)

Pull a quoted or recent inbound image and set it as the current group profile picture (optional HD mode).

## Launch Syntax
`/setgpp target="quoted" hd="false"`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:set_profile_picture`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/media.md`

## Parameters
- `target` (optional; default: "quoted"): Image selector: quoted (default), latest, or messageId.
- `hd` (optional; default: "false"): Set to true for full HD profile picture upload.

```json quick-action
{
  "slug": "setgpp",
  "command": "/setgpp",
  "title": "Set Group Profile Picture",
  "description": "Pull a quoted or recent inbound image and set it as the current group profile picture (optional HD mode).",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:set_profile_picture"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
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
        "jid": "{{chatId}}",
        "path": "{{steps.media.path}}",
        "hd": "{{hd|false}}"
      }
    }
  ]
}
```
