import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

interface CacheFile<T> {
  storedAt: string;
  value: T;
}

export interface CacheResult<T> {
  value: T;
  storedAt: Date;
  stale: boolean;
}

export class FileCache {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = resolve(directory);
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async getFresh<T>(key: string, ttlSeconds: number): Promise<CacheResult<T> | undefined> {
    const entry = await this.getAny<T>(key);
    if (!entry) {
      return undefined;
    }
    const ageMs = Date.now() - entry.storedAt.getTime();
    if (ageMs > ttlSeconds * 1000) {
      return undefined;
    }
    return { ...entry, stale: false };
  }

  async getAny<T>(key: string): Promise<CacheResult<T> | undefined> {
    try {
      const raw = await readFile(this.pathFor(key), "utf8");
      const parsed = JSON.parse(raw) as CacheFile<T>;
      const storedAt = new Date(parsed.storedAt);
      if (Number.isNaN(storedAt.getTime())) {
        return undefined;
      }
      return { value: parsed.value, storedAt, stale: true };
    } catch {
      return undefined;
    }
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.initialize();
    const target = this.pathFor(key);
    const temporary = `${target}.${randomUUID()}.tmp`;
    const payload: CacheFile<T> = {
      storedAt: new Date().toISOString(),
      value,
    };

    await writeFile(temporary, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch {
      // Missing cache entries are already deleted.
    }
  }

  private pathFor(key: string): string {
    const digest = createHash("sha256").update(key).digest("hex");
    return join(this.directory, `${digest}.json`);
  }
}
