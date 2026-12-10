# Quick Action: Manage WhatsApp AI Groups (`/aigroup`)

Inspect AI group metadata, create an AI group, add/block a bot, leave, or send an AI group prompt.

## Launch Syntax
`/aigroup action="metadata" subject=<optional> botUser=<optional> text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:ai_group`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "metadata"): metadata (default), create, add_bot, leave, prompt, bots_list, bot_profile, block_bot, or unblock_bot.
- `subject` (optional): AI group title (for create).
- `botUser` (optional): Bot JID/handle (for add_bot/bot_profile/block_bot).
- `text` (optional): Prompt text (for action=prompt).

```json quick-action
{
  "slug": "aigroup",
  "command": "/aigroup",
  "title": "Manage WhatsApp AI Groups",
  "description": "Inspect AI group metadata, create an AI group, add/block a bot, leave, or send an AI group prompt.",
  "combines": {
    "tools": [
      "whatsapp_operation:ai_group"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [
    {
      "name": "action",
      "required": false,
      "default": "metadata",
      "description": "metadata (default), create, add_bot, leave, prompt, bots_list, bot_profile, block_bot, or unblock_bot."
    },
    {
      "name": "subject",
      "required": false,
      "description": "AI group title (for create)."
    },
    {
      "name": "botUser",
      "required": false,
      "description": "Bot JID/handle (for add_bot/bot_profile/block_bot)."
    },
    {
      "name": "text",
      "required": false,
      "description": "Prompt text (for action=prompt)."
    }
  ],
  "steps": [
    {
      "alias": "ai",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "ai_group",
        "action": "{{action|metadata}}",
        "jid": "{{jid|}}",
        "subject": "{{subject|}}",
        "botUser": "{{botUser|}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
