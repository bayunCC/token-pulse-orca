// Minimal Node built-in declarations so the plugin stays zero-dependency without node_modules.
declare const process: {
  platform: string
  env: Record<string, string | undefined>
}

declare const Buffer: {
  alloc(size: number): Uint8Array
  from(data: Uint8Array | ArrayBuffer | number[]): Uint8Array & {
    toString(encoding?: string): string
    subarray(start?: number, end?: number): Uint8Array
  }
  isBuffer(value: unknown): value is Uint8Array
}

declare function setInterval(cb: () => void, ms: number): ReturnType<typeof globalThis.setTimeout>
declare function clearInterval(id: ReturnType<typeof globalThis.setTimeout>): void
declare function setTimeout(cb: () => void, ms: number): number
declare function clearTimeout(id: number): void
declare function setImmediate(cb: () => void): void

declare module 'node:os' {
  export function homedir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string, suffix?: string): string
  export function extname(p: string): string
  export function resolve(...paths: string[]): string
}

declare module 'node:url' {
  export function pathToFileURL(path: string): URL
}

declare module 'node:fs' {
  export interface StatResult {
    size: number
    mtimeMs: number
    ino: number | bigint
    isFile(): boolean
    isDirectory(): boolean
  }
  export function existsSync(path: string): boolean
  export function statSync(path: string, options?: { throwIfNoEntry?: boolean; bigint?: boolean }): StatResult | undefined
  export function readdirSync(
    path: string,
    options?: { withFileTypes?: boolean; recursive?: boolean }
  ): Array<string | { name: string; parentPath?: string; isFile(): boolean; isDirectory(): boolean }>
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readFileSync(path: string): Uint8Array
  export function openSync(path: string, flags: string): number
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number
  export function closeSync(fd: number): void
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(location: string | URL, options?: { readOnly?: boolean; timeout?: number })
    exec(sql: string): void
    prepare(sql: string): {
      get(...params: unknown[]): Record<string, unknown> | undefined
      all(...params: unknown[]): Record<string, unknown>[]
    }
    close(): void
  }
}
