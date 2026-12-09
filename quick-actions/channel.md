# Quick Action: Manage WhatsApp Channels (`/channel`)

List subscribed WhatsApp channels/newsletters, create a channel, inspect invite info, follow/unfollow, mute/unmute, update, post, or react.

## Launch Syntax
`/channel action="subscribed" target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:newsletter_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`, `sockets/bailey/messages-send.md`

## Parameters
- `action` (optional; default: "subscribed"): subscribed (default), create, info, follow, unfollow, mute, unmute, update, post, or react.
- `target` (optional): Channel invite link/code, name, or parameter target (pass jid=..., name=..., text=... as needed).

```json quick-action
{
  "slug": "channel",
  "command": "/channel",
  "title": "Manage WhatsApp Channels",
  "description": "List subscribed WhatsApp channels/newsletters, create a channel, inspect invite info, follow/unfollow, mute/unmute, update, post, or react.",
  "combines": {
    "tools": [
      "whatsapp_operation:newsletter_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md",
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "action",
      "required": false,
      "default": "subscribed",
      "description": "subscribed (default), create, info, follow, unfollow, mute, unmute, update, post, or react."
    },
    {
      "name": "target",
      "required": false,
      "description": "Channel invite link/code, name, or parameter target (pass jid=..., name=..., text=... as needed)."
    }
  ],
  "steps": [
    {
      "alias": "channelResult",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "newsletter_action",
        "action": "{{action|subscribed}}",
        "inviteCode": "{{target|}}",
        "jid": "{{jid|}}",
        "name": "{{name|}}",
        "text": "{{text|}}",
        "description": "{{description|}}",
        "messageId": "{{messageId|}}",
        "emoji": "{{emoji|}}"
      }
    }
  ]
}
```
