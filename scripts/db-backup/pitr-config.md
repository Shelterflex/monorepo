# Point-In-Time Recovery (PITR) Setup

To enable Point-In-Time Recovery in PostgreSQL, follow these configuration steps in your `postgresql.conf` and `pg_hba.conf`.

## 1. PostgreSQL Configuration (`postgresql.conf`)

Enable WAL archiving to capture data changes between daily backups:

```conf
# Settings for Continuous Archiving
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /mnt/server/archivedir/%f && cp %p /mnt/server/archivedir/%f'
archive_timeout = 60 # Force a WAL switch every 60 seconds (reduces RPO to 1 minute)
```

## 2. Directory Structure

Ensure the archive directory exists and is writable by the `postgres` user:

```bash
mkdir -p /mnt/server/archivedir
chown postgres:postgres /mnt/server/archivedir
```

## 3. Base Backups

import { Injectable, Logger } from '@nestjs/common';

export type SourceChangeType = 'corrected' | 'removed' | 'backfilled';

export interface SourceEventChange {
  type: SourceChangeType;
  scopeIds: string[];      // opaque ids/time buckets of affected aggregates, NOT event content
}

interface Entry<T> { value: T; computedAt: number; version: number }

export const MAX_STALE_MS = Number(process.env.TRACTION_MAX_STALE_MS ?? 5 * 60_000);

@Injectable()
export class TractionCacheService {
  private readonly logger = new Logger(TractionCacheService.name);
  private readonly store = new Map<string, Entry<unknown>>();   // swap for Redis if you use it
  private readonly versions = new Map<string, number>();

  private versionOf(scopeId: string): number {
    return this.versions.get(scopeId) ?? 0;
  }

  private key(scopeId: string) {
    return `traction:${scopeId}`;
  }

  async getOrCompute<T>(scopeId: string, compute: () => Promise<T>, now = Date.now()): Promise<T> {
    const version = this.versionOf(scopeId);
    const hit = this.store.get(this.key(scopeId)) as Entry<T> | undefined;
    if (hit && hit.version === version && now - hit.computedAt <= MAX_STALE_MS) {
      return hit.value;
    }
    const value = await compute();
    // Only store if no invalidation happened while computing
    if (this.versionOf(scopeId) === version) {
      this.store.set(this.key(scopeId), { value, computedAt: now, version });
    }
    return value;
  }

  /** Call whenever source events are corrected, removed, or backfilled. */
  invalidate(change: SourceEventChange): void {
    for (const id of new Set(change.scopeIds)) {
      this.versions.set(id, this.versionOf(id) + 1);
      this.store.delete(this.key(id));
    }
    // Diagnostics: type and count only, no ids tied to content, no payloads
    this.logger.log(`traction invalidation type=${change.type} scopes=${new Set(change.scopeIds).size}`);
  }
}

While `pg_dump` provides logical backups, PITR requires physical base backups once a week:

```bash
pg_basebackup -h localhost -D /mnt/backups/base -Ft -z -P
```

## 4. Recovery Point Objective (RPO)
With `archive_timeout = 60`, your RPO is effectively **1 minute**, meaning you could lose at most 1 minute of data in a disaster.
