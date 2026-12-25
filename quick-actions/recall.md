# Quick Action: Cross-Chat Recall (`/recall`)

Search across all chats (or all chats related to the sender) for memories, messages, episodes, and triggers using fast keyword queries.

## Launch Syntax
`/recall query=<optional>`

## Combines
- **Tools / Operations**: `search_memory`
- **Skills**: `skills/memory-protocol.md`

## Parameters
- `query` (optional): Topic or keywords to search across chats (e.g. "antilink setup").

```json quick-action
{
  "slug": "recall",
  "command": "/recall",
  "title": "Cross-Chat Recall",
  "description": "Search across all chats (or all chats related to the sender) for memories, messages, episodes, and triggers using fast keyword queries.",
  "combines": {
    "tools": [
      "search_memory"
    ],
    "skills": [
      "skills/memory-protocol.md"
    ],
    "sockets": []
  },
  "parameters": [
    {
      "name": "query",
      "required": false,
      "description": "Topic or keywords to search across chats (e.g. \"antilink setup\")."
    }
  ],
  "steps": [
    {
      "alias": "recall",
      "tool": "search_memory",
      "arguments": {
        "scope": "{{scope|all}}",
        "query": "{{query|}}",
        "keywords": "{{keywords|}}",
        "limit": "{{limit|15}}",
        "includeMessages": true,
        "includeEpisodes": true,
        "includeTriggers": true
      }
    }
  ]
}
```
