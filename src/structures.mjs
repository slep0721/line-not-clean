/**
 * Explicit Data Structures for the Restaurant Reservation Extension:
 * 1. FifoQueue  - Circular buffer / head-index FIFO queue for table waitlists.
 * 2. MinHeap    - Binary min-heap ordered by timestamp for dining reminders (supports lazy deletion).
 * 3. HashTable  - Separate-chaining hash table for O(1) average reservation/waitlist/phone lookup.
 */

export class FifoQueue {
  #items = [];
  #head = 0;

  enqueue(item) {
    this.#items.push(item);
  }

  dequeue() {
    if (this.isEmpty()) return null;
    const item = this.#items[this.#head];
    this.#head += 1;
    // Compact backing storage when unused prefix grows large to keep O(1) amortized dequeue.
    if (this.#head > 32 && this.#head * 2 >= this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return item;
  }

  peek() {
    return this.isEmpty() ? null : this.#items[this.#head];
  }

  size() {
    return this.#items.length - this.#head;
  }

  isEmpty() {
    return this.size() === 0;
  }

  toArray() {
    return this.#items.slice(this.#head);
  }

  indexOf(predicate) {
    for (let index = this.#head; index < this.#items.length; index += 1) {
      if (predicate(this.#items[index])) return index - this.#head;
    }
    return -1;
  }

  removeWhere(predicate) {
    const kept = [];
    const removed = [];
    for (let index = this.#head; index < this.#items.length; index += 1) {
      const item = this.#items[index];
      if (predicate(item)) removed.push(item);
      else kept.push(item);
    }
    this.#items = kept;
    this.#head = 0;
    return removed;
  }

  clear() {
    this.#items = [];
    this.#head = 0;
  }
}

export class MinHeap {
  #heap = [];
  #compare;

  constructor(compare = (left, right) => left.triggerAtMs - right.triggerAtMs) {
    this.#compare = compare;
  }

  size() {
    return this.#heap.length;
  }

  isEmpty() {
    return this.#heap.length === 0;
  }

  peek() {
    return this.#heap.length > 0 ? this.#heap[0] : null;
  }

  push(item) {
    this.#heap.push(item);
    this.#siftUp(this.#heap.length - 1);
  }

  pop() {
    if (this.#heap.length === 0) return null;
    const top = this.#heap[0];
    const last = this.#heap.pop();
    if (this.#heap.length > 0) {
      this.#heap[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  clear() {
    this.#heap = [];
  }

  toArray() {
    return [...this.#heap];
  }

  #siftUp(index) {
    let current = index;
    while (current > 0) {
      const parent = Math.floor((current - 1) / 2);
      if (this.#compare(this.#heap[current], this.#heap[parent]) >= 0) break;
      [this.#heap[current], this.#heap[parent]] = [this.#heap[parent], this.#heap[current]];
      current = parent;
    }
  }

  #siftDown(index) {
    let current = index;
    const length = this.#heap.length;
    while (true) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;

      if (left < length && this.#compare(this.#heap[left], this.#heap[smallest]) < 0) {
        smallest = left;
      }
      if (right < length && this.#compare(this.#heap[right], this.#heap[smallest]) < 0) {
        smallest = right;
      }
      if (smallest === current) break;

      [this.#heap[current], this.#heap[smallest]] = [this.#heap[smallest], this.#heap[current]];
      current = smallest;
    }
  }
}

export class HashTable {
  #buckets;
  #count = 0;

  constructor(initialCapacity = 53) {
    this.#buckets = Array.from({ length: initialCapacity }, () => []);
  }

  size() {
    return this.#count;
  }

  capacity() {
    return this.#buckets.length;
  }

  #hash(key, bucketCount = this.#buckets.length) {
    const str = String(key);
    let hash = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % bucketCount;
  }

  set(key, value) {
    const strKey = String(key);
    if ((this.#count + 1) / this.#buckets.length > 0.75) {
      this.#resize(this.#buckets.length * 2 + 1);
    }
    const idx = this.#hash(strKey);
    const bucket = this.#buckets[idx];
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i][0] === strKey) {
        bucket[i][1] = value;
        return;
      }
    }
    bucket.push([strKey, value]);
    this.#count += 1;
  }

  get(key) {
    const strKey = String(key);
    const bucket = this.#buckets[this.#hash(strKey)];
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i][0] === strKey) return bucket[i][1];
    }
    return undefined;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  delete(key) {
    const strKey = String(key);
    const bucket = this.#buckets[this.#hash(strKey)];
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i][0] === strKey) {
        bucket.splice(i, 1);
        this.#count -= 1;
        return true;
      }
    }
    return false;
  }

  clear() {
    this.#buckets = Array.from({ length: 53 }, () => []);
    this.#count = 0;
  }

  values() {
    const result = [];
    for (const bucket of this.#buckets) {
      for (const [, value] of bucket) result.push(value);
    }
    return result;
  }

  entries() {
    const result = [];
    for (const bucket of this.#buckets) {
      for (const entry of bucket) result.push([entry[0], entry[1]]);
    }
    return result;
  }

  #resize(newCapacity) {
    const oldBuckets = this.#buckets;
    this.#buckets = Array.from({ length: newCapacity }, () => []);
    this.#count = 0;
    for (const bucket of oldBuckets) {
      for (const [key, value] of bucket) {
        this.set(key, value);
      }
    }
  }
}
