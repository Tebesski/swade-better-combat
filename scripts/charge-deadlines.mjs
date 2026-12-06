export class ChargeDeadlines {
  #items = new Map();
  #sorted = null;

  set(item, expiresAt, readyAt) {
    const previous = this.#items.get(item);
    if (previous?.expiresAt === expiresAt && previous?.readyAt === readyAt) return;
    this.#items.set(item, {expiresAt, readyAt});
    this.#sorted = null;
  }

  delete(item) {
    if (this.#items.delete(item)) this.#sorted = null;
  }

  get(item) { return this.#items.get(item); }
  keys() { return this.#items.keys(); }

  crossed(from, to) {
    if (from === to || !this.#items.size) return [];
    if (!this.#sorted) {
      const entries = [];
      for (const [item, {expiresAt, readyAt}] of this.#items) {
        entries.push({item, time: expiresAt});
        if (Number.isFinite(readyAt) && readyAt !== expiresAt) entries.push({item, time: readyAt});
      }
      this.#sorted = entries.sort((a, b) => a.time - b.time);
    }
    const lower = Math.min(from, to), upper = Math.max(from, to);
    const entries = this.#sorted;
    if (upper < entries[0].time || lower >= entries.at(-1).time) return [];
    let start = 0, end = entries.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (entries[middle].time <= lower) start = middle + 1;
      else end = middle;
    }
    if (entries[start].time > upper) return [];
    const result = new Set();
    for (let index = start; index < entries.length && entries[index].time <= upper; index++) result.add(entries[index].item);
    return result;
  }
}
