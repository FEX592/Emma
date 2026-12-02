# Baileys groups

The official repository README lists group metadata, creation, subject/description/settings, invite operations, requests, ephemeral settings, and participant operations. These are high-impact external operations and must be split into individual capabilities with explicit permissions.

Read group metadata before changing it when policy allows. Cache metadata only with bounded freshness and invalidation on `groups.update` and `group-participants.update`. Never join a group, accept a request, change membership, or modify settings because a model or message merely asked for it; apply owner/admin policy and approval.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
