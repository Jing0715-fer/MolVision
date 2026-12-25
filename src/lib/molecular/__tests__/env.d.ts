declare module 'bun:test' {
  interface AsymmetricMatchers {
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toStrictEqual(expected: unknown): void
    toContain(expected: unknown): void
    toContainEqual(expected: unknown): void
    toMatch(expected: string | RegExp): void
    toHaveLength(expected: number): void
    toBeCloseTo(expected: number, numDigits?: number): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toBeLessThan(expected: number): void
    toBeLessThanOrEqual(expected: number): void
    toBeUndefined(): void
    toBeDefined(): void
    toBeNull(): void
    toBeTruthy(): void
    toBeFalsy(): void
    toBeNaN(): void
    toBeInstanceOf(expected: unknown): void
    toThrow(expected?: string | RegExp | Error): void
  }

  interface Matchers extends AsymmetricMatchers {
    not: AsymmetricMatchers
    resolves: AsymmetricMatchers & { not: AsymmetricMatchers }
    rejects: AsymmetricMatchers & { not: AsymmetricMatchers }
  }

  export function describe(name: string, fn: () => void): void
  export function it(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
  export function beforeAll(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void
  export function expect<T>(actual: T): Matchers
}
