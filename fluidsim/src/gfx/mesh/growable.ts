// Typed arrays that grow by doubling, for generators that do not know their output size up front.

export class GrowableF32 {
  data = new Float32Array(1024);
  length = 0;

  #reserve(n: number) {
    if (this.length + n <= this.data.length) return;
    let size = this.data.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Float32Array(size);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  push3(a: number, b: number, c: number) {
    this.#reserve(3);
    this.data[this.length++] = a;
    this.data[this.length++] = b;
    this.data[this.length++] = c;
  }

  push(v: number) {
    this.#reserve(1);
    this.data[this.length++] = v;
  }

  /** A copy of the filled part, in a buffer of its own. */
  take(): Float32Array<ArrayBuffer> {
    return this.data.slice(0, this.length);
  }
}

export class GrowableU32 {
  data = new Uint32Array(1024);
  length = 0;

  #reserve(n: number) {
    if (this.length + n <= this.data.length) return;
    let size = this.data.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint32Array(size);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  push3(a: number, b: number, c: number) {
    this.#reserve(3);
    this.data[this.length++] = a;
    this.data[this.length++] = b;
    this.data[this.length++] = c;
  }

  push(v: number) {
    this.#reserve(1);
    this.data[this.length++] = v;
  }

  take(): Uint32Array<ArrayBuffer> {
    return this.data.slice(0, this.length);
  }
}
