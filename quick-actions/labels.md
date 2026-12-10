# Quick Action: Manage Business Chat Labels (`/labels`)

Add or remove WhatsApp Business labels on the current chat or a specific message.

## Launch Syntax
`/labels labelId=<required> action="chat_label_add" messageId=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:business_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `labelId` (required): Business label ID or label identifier.
- `action` (optional; default: "chat_label_add"): chat_label_add (default), chat_label_remove, message_label_add, or message_label_remove.
- `messageId` (optional): Target messageId when labeling a message.

```json quick-action
{
  "slug": "labels",
  "command": "/labels",
  "title": "Manage Business Chat Labels",
  "description": "Add or remove WhatsApp Business labels on the current chat or a specific message.",
  "combines": {
    "tools": [
      "whatsapp_operation:business_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "labelId",
      "required": true,
      "description": "Business label ID or label identifier."
    },
    {
      "name": "action",
      "required": false,
      "default": "chat_label_add",
      "description": "chat_label_add (default), chat_label_remove, message_label_add, or message_label_remove."
    },
    {
      "name": "messageId",
      "required": false,
      "description": "Target messageId when labeling a message."
    }
  ],
  "steps": [
    {
      "alias": "labeled",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "business_action",
        "action": "{{action|chat_label_add}}",
        "jid": "{{chatId}}",
        "labelId": "{{labelId}}",
        "messageId": "{{messageId|}}"
      }
    }
  ]
}
```
