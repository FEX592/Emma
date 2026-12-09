# Quick Action: Clear Chat Messages (`/clearchat`)

Clear message history in the current WhatsApp chat via chatModify.

## Launch Syntax
`/clearchat`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_modify`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "clearchat",
  "command": "/clearchat",
  "title": "Clear Chat Messages",
  "description": "Clear message history in the current WhatsApp chat via chatModify.",
  "combines": {
    "tools": [
      "whatsapp_operation:chat_modify"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "cleared",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_modify",
        "jid": "{{chatId}}",
        "chatAction": "clear"
      }
    }
  ]
}
```
