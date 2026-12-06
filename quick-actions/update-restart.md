# Quick Action: `/update-restart`

Pull the latest repository updates (`git pull`), perform a proper complete shutdown, and start `./run.sh` in one shot.

```json quick-action
{
  "slug": "update-restart",
  "command": "/update-restart",
  "title": "Self-Update & Restart (git pull, shutdown, ./run.sh)",
  "description": "Owner-only 1-shot self-update that runs git pull, performs a complete shutdown, and starts ./run.sh.",
  "combines": {
    "tools": ["manage_system_update"],
    "skills": ["skills/self-diagnostics-and-repair.md"],
    "sockets": []
  },
  "parameters": [
    {
      "name": "mode",
      "required": false,
      "default": "update",
      "description": "Update action to execute: status, check, update (default), or restart."
    },
    {
      "name": "allowDirty",
      "required": false,
      "default": "false",
      "description": "Allow updating even when tracked local changes exist (true or false)."
    },
    {
      "name": "remote",
      "required": false,
      "default": "",
      "description": "Optional git remote name (defaults to tracking remote or origin)."
    },
    {
      "name": "branch",
      "required": false,
      "default": "",
      "description": "Optional git branch name (defaults to checked-out branch)."
    }
  ],
  "steps": [
    {
      "alias": "systemUpdate",
      "tool": "manage_system_update",
      "arguments": {
        "action": "{{mode|update}}",
        "allowDirty": "{{allowDirty|false}}",
        "remote": "{{remote}}",
        "branch": "{{branch}}"
      }
    }
  ]
}
```
