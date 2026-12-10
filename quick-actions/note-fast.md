# Quick Action: Save Fast Note (`/note-fast`)

Save a quick preference note directly

## Launch Syntax
`/note-fast value=<required>`

## Combines
- **Tools / Operations**: `save_memory`

## Parameters
- `value` (required): Reusable runtime parameter.

```json quick-action
{
  "slug": "note-fast",
  "command": "/note-fast",
  "title": "Save Fast Note",
  "description": "Save a quick preference note directly",
  "combines": {
    "tools": [
      "save_memory"
    ],
    "skills": [],
    "sockets": []
  },
  "parameters": [
    {
      "name": "value",
      "required": true,
      "description": ""
    }
  ],
  "steps": [
    {
      "alias": "saved",
      "tool": "save_memory",
      "arguments": {
        "key": "fast.note",
        "content": "{{value}}",
        "scope": "actor",
        "kind": "fact"
      }
    }
  ]
}
```
