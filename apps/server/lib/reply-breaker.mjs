// Stops EMMA trading replies forever with another bot: caps agent replies per chat and sender.
export function createReplyBreaker({ maxReplies = 8, windowMs = 120_000, now = Date.now } = {}) {
  const recent = new Map();
  return {
    allow(chatId, senderId) {
      const at = now();
      const key = `${chatId}\u0000${senderId}`;
      const hits = (recent.get(key) || []).filter(time => at - time < windowMs);
      const allowed = hits.length < maxReplies;
      if (allowed) hits.push(at);
      recent.set(key, hits);
      if (recent.size > 1000) recent.delete(recent.keys().next().value);
      return allowed;
    }
  };
}
