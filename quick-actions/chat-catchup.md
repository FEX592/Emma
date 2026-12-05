# Quick Action: Chat Catch-Up (`/chat-catchup`)

Pull recent chat history, recent inbound media items, and shared chat memories in one combined shot to catch up fast on any conversation.

## Launch Syntax
`/chat-catchup query=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:read_chat_history`, `whatsapp_operation:list_media`, `search_memory`
- **Skills**: `skills/memory-protocol.md`, `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/message-management.md`, `sockets/bailey/media.md`

## Parameters
- `query` (optional): Optional keyword filter for recent media and shared chat memories.
- `chatId` (optional): Target chat JID; defaults automatically to the current chat.

```json quick-action
{
  "slug": "chat-catchup",
  "command": "/chat-catchup",
  "title": "Chat Catch-Up",
  "description": "Read recent messages, list recent inbound media, and check shared chat memory in a single call.",
  "combines": {
    "tools": [
      "whatsapp_operation:read_chat_history",
      "whatsapp_operation:list_media",
      "search_memory"
    ],
    "skills": [
      "skills/memory-protocol.md",
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/message-management.md",
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "query",
      "required": false,
      "description": "Optional topic or filename filter for media and shared memories."
    },
    {
      "name": "chatId",
      "required": false,
      "description": "Optional target chat JID; defaults to current chat."
    }
  ],
  "steps": [
    {
      "alias": "history",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "read_chat_history",
        "jid": "{{chatId}}",
        "limit": 20
      }
    },
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "list_media",
        "jid": "{{chatId}}",
        "query": "{{query}}",
        "limit": 10
      }
    },
    {
      "alias": "memories",
      "tool": "search_memory",
      "arguments": {
        "scope": "chat",
        "query": "{{query}}"
      }
    }
  ]
}
```
