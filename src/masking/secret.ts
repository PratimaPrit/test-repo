import { inspect } from 'node:util';

const MASK = '*** secret ***';

// A value that must never reach a log line, an error dump or a JSON body. Every way of turning it into text gives
// the mask; the value itself is only reachable through `expose()`.
export class Secret<T = string> {
  // a private field is invisible to JSON.stringify, object spread, Object.keys and util.inspect
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  // Call this at the point of use (signing, connecting), and do not keep the result in a variable that outlives it.
  expose(): T {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}
