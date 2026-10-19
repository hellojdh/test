// 바이트 한도가 있는 LRU 캐시. 값마다 크기와 만료 시간을 지정할 수 있다.
export class LruCache {
  constructor({ maxBytes = Infinity, maxEntries = 50000, now = Date.now } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.now = now;
    this.map = new Map();
    this.bytes = 0;
  }

  get(key) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp && e.exp <= this.now()) {
      this.#remove(key, e);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key, value, { size = 1, ttlMs = 0 } = {}) {
    const old = this.map.get(key);
    if (old) this.#remove(key, old);
    if (size > this.maxBytes) return;
    this.map.set(key, { value, size, exp: ttlMs ? this.now() + ttlMs : 0 });
    this.bytes += size;
    while (this.bytes > this.maxBytes || this.map.size > this.maxEntries) {
      const [k, e] = this.map.entries().next().value;
      this.#remove(k, e);
    }
  }

  #remove(key, e) {
    this.map.delete(key);
    this.bytes -= e.size;
  }
}

// 같은 키로 동시에 들어온 요청은 한 번만 실행하고 결과를 나눠 쓴다.
export class SingleFlight {
  constructor() {
    this.inflight = new Map();
  }

  do(key, fn) {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = Promise.resolve()
      .then(fn)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}
