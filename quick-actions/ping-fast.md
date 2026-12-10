# Quick Action: Fast Ping (`/ping-fast`)

Instant scheduled action without LLM

## Launch Syntax
`/ping-fast tag="ok"`

## Combines
- **Tools / Operations**: `save_memory`

## Parameters
- `tag` (optional; default: "ok"): Reusable runtime parameter.

```json quick-action
{
  "slug": "ping-fast",
  "command": "/ping-fast",
  "title": "Fast Ping",
  "description": "Instant scheduled action without LLM",
  "combines": {
    "tools": [
      "save_memory"
    ],
    "skills": [],
    "sockets": []
  },
  "parameters": [
    {
      "name": "tag",
      "required": false,
      "default": "ok",
      "description": ""
    }
  ],
  "steps": [
    {
      "alias": "mem",
      "tool": "save_memory",
      "arguments": {
        "key": "sched.ping",
        "content": "{{tag}}",
        "scope": "actor",
        "kind": "fact"
      }
    }
  ]
}
```
