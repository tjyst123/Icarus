import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export interface HealthSnapshot {
  status: "starting" | "connected" | "degraded" | "stopped";
  startedAt: string;
  updatedAt: string;
  lastEventAt?: string;
  lastReadyAt?: string;
  lastErrorAt?: string;
  lastError?: string;
}

export class HealthState {
  private snapshot: HealthSnapshot;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
    const now = new Date().toISOString();
    this.snapshot = {
      status: "starting",
      startedAt: now,
      updatedAt: now,
    };
  }

  async setConnected(): Promise<void> {
    const now = new Date().toISOString();
    this.snapshot = {
      ...this.snapshot,
      status: "connected",
      updatedAt: now,
      lastReadyAt: now,
    };
    await this.flush();
  }

  async recordEvent(): Promise<void> {
    const now = new Date().toISOString();
    this.snapshot = {
      ...this.snapshot,
      updatedAt: now,
      lastEventAt: now,
    };
    await this.flush();
  }

  async recordError(message: string): Promise<void> {
    const now = new Date().toISOString();
    this.snapshot = {
      ...this.snapshot,
      status: "degraded",
      updatedAt: now,
      lastErrorAt: now,
      lastError: message.slice(0, 500),
    };
    await this.flush();
  }

  async stop(): Promise<void> {
    const now = new Date().toISOString();
    this.snapshot = {
      ...this.snapshot,
      status: "stopped",
      updatedAt: now,
    };
    await this.flush();
  }

  get(): Readonly<HealthSnapshot> {
    return this.snapshot;
  }

  private async flush(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(this.snapshot, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, this.filePath);
  }
}
