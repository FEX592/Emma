# Quick Action: Edit Own Message (`/editmsg`)

Edit EMMA's quoted (or latest own) message in the current WhatsApp chat.

## Launch Syntax
`/editmsg text=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:edit_message`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `text` (required): New message text.

```json quick-action
{
  "slug": "editmsg",
  "command": "/editmsg",
  "title": "Edit Own Message",
  "description": "Edit EMMA's quoted (or latest own) message in the current WhatsApp chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:edit_message"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "text",
      "required": true,
      "description": "New message text."
    }
  ],
  "steps": [
    {
      "alias": "edited",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "edit_message",
        "jid": "{{chatId}}",
        "messageId": "{{quotedMessageId|latest}}",
        "text": "{{text}}"
      }
    }
  ]
}
```
