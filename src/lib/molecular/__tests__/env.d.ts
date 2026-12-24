declare module 'bun:test' {
  export function describe(name: string, fn: () => void): void
  export function it(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export function expect<T>(actual: T): {
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toBeCloseTo(expected: number, numDigits?: number): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toBeLessThan(expected: number): void
    toBeLessThanOrEqual(expected: number): void
    toBeUndefined(): void
    toBeNull(): void
    not: {
      toBe(expected: unknown): void
      toEqual(expected: unknown): void
      toBeNull(): void
      toBeUndefined(): void
    }
  }
}
