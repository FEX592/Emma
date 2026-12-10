# Quick Action: Unlock Group Chat and Info (`/unlockgc`)

Unlock both group messaging and group info edits so all members can participate.

## Launch Syntax
`/unlockgc`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "unlockgc",
  "command": "/unlockgc",
  "title": "Unlock Group Chat and Info",
  "description": "Unlock both group messaging and group info edits so all members can participate.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_update"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "unlocked",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "unlock_all"
      }
    }
  ]
}
```
