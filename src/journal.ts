import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Venue } from './domain.js';

export class GuardError extends Error {}
export const limits = {
  orderUsd: 100,
  sessionUsd: 500,
  dailyUsd: 1000,
  openOrders: 5,
};
export interface Reservation {
  ref: string;
  venue: Venue;
  symbol: string;
  account: string;
  cents: number;
}
export interface Owned extends Reservation {
  orderId: string;
}
export class Journal {
  private db: DatabaseSync;
  private session = randomUUID();
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS orders(
 ref TEXT PRIMARY KEY, session TEXT NOT NULL, day TEXT NOT NULL,
 venue TEXT NOT NULL,symbol TEXT NOT NULL,account TEXT NOT NULL,cents INTEGER NOT NULL,
 orderId TEXT,state TEXT NOT NULL, UNIQUE(venue,symbol,account,orderId)
 ) STRICT;`);
  }
  reserve(r: Reservation, now: number) {
    if (
      !Number.isSafeInteger(r.cents) ||
      r.cents < 1 ||
      r.cents > limits.orderUsd * 100
    )
      throw new GuardError('Order limit exceeded');
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const totals = this.db
        .prepare(
          `SELECT
 COALESCE(SUM(cents) FILTER(WHERE session=?),0) AS session,
 COALESCE(SUM(cents) FILTER(WHERE day=?),0) AS daily,
 COUNT(*) FILTER(WHERE state!='closed') AS active
 FROM orders`,
        )
        .get(this.session, day)!;
      if (Number(totals.session) + r.cents > limits.sessionUsd * 100)
        throw new GuardError('Session limit exceeded');
      if (Number(totals.daily) + r.cents > limits.dailyUsd * 100)
        throw new GuardError('Daily limit exceeded');
      if (Number(totals.active) >= limits.openOrders)
        throw new GuardError('Open order limit reached');
      const change = this.db
        .prepare(
          "INSERT OR IGNORE INTO orders VALUES (?,?,?,?,?,?,?,NULL,'pending')",
        )
        .run(r.ref, this.session, day, r.venue, r.symbol, r.account, r.cents);
      if (!change.changes) throw new GuardError('Slice already reserved');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  acknowledge(ref: string, orderId: string, closed: boolean) {
    this.db
      .prepare(
        "UPDATE orders SET orderId=?,state=? WHERE ref=? AND state='pending'",
      )
      .run(orderId, closed ? 'closed' : 'open', ref);
  }
  owned() {
    return this.db
      .prepare(
        "SELECT ref,venue,symbol,account,cents,orderId FROM orders WHERE state='open'",
      )
      .all() as unknown as Owned[];
  }
  claim(ref: string) {
    return (
      this.db
        .prepare(
          "UPDATE orders SET state='cancelling' WHERE ref=? AND state='open'",
        )
        .run(ref).changes === 1
    );
  }
  finish(ref: string, closed: boolean) {
    this.db
      .prepare("UPDATE orders SET state=? WHERE ref=? AND state='cancelling'")
      .run(closed ? 'closed' : 'open', ref);
  }
  close() {
    this.db.close();
  }
}
