// Who has typed each player's keyword and is waiting to be picked.

export class Pools {
  #pools = new Map(); // slot id -> Map(login -> { name, at })
  #now;

  constructor({ now = Date.now } = {}) {
    this.#now = now;
  }

  #pool(slotId) {
    if (!this.#pools.has(slotId)) this.#pools.set(slotId, new Map());
    return this.#pools.get(slotId);
  }

  join(slotId, login, name) {
    this.#pool(slotId).set(login, { name, at: this.#now() });
  }

  remove(login) {
    for (const pool of this.#pools.values()) pool.delete(login);
  }

  clear(slotId) {
    this.#pools.delete(slotId);
  }

  /** Forgets anyone who hasn't typed the keyword recently, so we don't pick people who left. */
  prune(maxAgeMs) {
    const cutoff = this.#now() - maxAgeMs;
    for (const pool of this.#pools.values()) {
      for (const [login, entry] of pool) if (entry.at < cutoff) pool.delete(login);
    }
  }

  size(slotId, excluded = new Set()) {
    let count = 0;
    for (const login of this.#pool(slotId).keys()) if (!excluded.has(login)) count++;
    return count;
  }

  /** @returns {{login: string, name: string}|null} */
  pick(slotId, excluded = new Set(), random = Math.random) {
    const pool = this.#pool(slotId);
    const waiting = [...pool.keys()].filter((login) => !excluded.has(login));
    if (!waiting.length) return null;
    const login = waiting[Math.floor(random() * waiting.length)];
    const { name } = pool.get(login);
    pool.delete(login);
    return { login, name };
  }
}
