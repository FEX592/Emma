# Quick Action: Save Note (`/save-note`)

Saves a note to actor memory.

## Launch Syntax
`/save-note note="ok"`

## Combines
- **Tools / Operations**: `save_memory`

## Parameters
- `note` (optional; default: "ok"): Note content

```json quick-action
{
  "slug": "save-note",
  "command": "/save-note",
  "title": "Save Note",
  "description": "Saves a note to actor memory.",
  "combines": {
    "tools": [
      "save_memory"
    ],
    "skills": [],
    "sockets": []
  },
  "parameters": [
    {
      "name": "note",
      "required": false,
      "default": "ok",
      "description": "Note content"
    }
  ],
  "steps": [
    {
      "alias": "mem",
      "tool": "save_memory",
      "arguments": {
        "key": "qa.note",
        "content": "{{note|ok}}",
        "scope": "actor",
        "kind": "fact"
      }
    }
  ]
}
```
