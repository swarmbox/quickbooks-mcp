// QuickBooks batch writes: several creates, updates or deletes in one POST to
// /batch, each mapped back to its own outcome.
//
// node-quickbooks has a batch method, but it cannot send a `requestid`, and the
// requestid is what makes a resend safe: QuickBooks answers a repeated requestid
// with the first response instead of running the batch again. So this goes
// through rest.ts's status-preserving qboSend.
//
// postBatch never throws for a QuickBooks or transport failure. Every failure
// becomes per-item outcomes, because a batch can half-succeed and the caller must
// learn exactly which items were saved, which were refused, and which are in an
// unknown state that has to be checked in QuickBooks before anything is resent.
// Fault text goes through formatQboError only, so no raw response, request
// config or header reaches output (CLAUDE.md § QBO Error Handling).

import { randomUUID } from "node:crypto";
import QuickBooks from "node-quickbooks";
import { qboSend } from "./rest.js";
import type { QboResponse } from "./rest.js";
import { markWriteIssued } from "./write-barrier.js";
import { extractQboFault, formatQboError } from "../utils/errors.js";
import type { QboFault } from "../utils/errors.js";

/** QuickBooks' documented cap on items in one batch request (error 1040 past it). */
const MAX_BATCH_ITEMS = 30;

// Short, so a transient blip is ridden out without holding the tool call long;
// QuickBooks times a request out at 45 s, so one resend stays well inside a call.
const DEFAULT_RESEND_DELAY_MS = 1000;

/** One write in a batch: the entity's resource name, the operation, and the entity body. */
export interface BatchItem {
  /** QuickBooks resource name, e.g. "Bill" or "JournalEntry"; the body is sent under this key. */
  entity: string;
  operation: "create" | "update" | "delete";
  /** The entity as the direct endpoint would take it (sparse update with Id and SyncToken, etc.). */
  body: Record<string, unknown>;
}

/**
 * What happened to one item.
 * - `ok`: QuickBooks saved it and returned the entity.
 * - `failed`: QuickBooks refused it with a Fault; nothing was written for it.
 * - `unknown`: the item's effect cannot be known from the response; check
 *   QuickBooks before resending it. `reason` is safe to show.
 */
export type BatchOutcome =
  | { status: "ok"; entity: Record<string, unknown> }
  | { status: "failed"; fault: QboFault }
  | { status: "unknown"; reason: string };

/** Options for postBatch. */
export interface PostBatchOptions {
  /** Wait before the single resend of a transient failure, in ms. */
  resendDelayMs?: number;
}

/** Caller-facing text for a failed outcome's Fault, through formatQboError. */
export function formatBatchFault(fault: QboFault): string {
  return formatQboError({
    Fault: {
      type: fault.type,
      Error: fault.errors.map((e) => ({ code: e.code, Message: e.message, Detail: e.detail, element: e.element })),
    },
  });
}

/** The response, or undefined when fetch itself rejected (a network error). */
async function attempt(client: QuickBooks, path: string, body: unknown): Promise<QboResponse | undefined> {
  try {
    return await qboSend(client, "POST", path, body);
  } catch {
    // Only a rejected fetch lands here. Its error is dropped rather than quoted:
    // the outcome says "a network error", and nothing raw reaches output.
    return undefined;
  }
}

function isOk(response: QboResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

function describeAttempt(response: QboResponse | undefined): string {
  return response ? `HTTP ${response.status}` : "a network error";
}

function allUnknown(count: number, reason: string): BatchOutcome[] {
  return Array.from({ length: count }, () => ({ status: "unknown", reason }));
}

/**
 * The Fault held under `value`'s own `Fault` (or `fault`) key, or undefined.
 * extractQboFault alone would also find one nested under `data`, `body` or
 * `response`, which is not QuickBooks' response shape (a gateway's, say) and
 * must not be read as QuickBooks refusing the write.
 */
function ownFault(value: unknown): QboFault | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const fault = record.Fault ?? record.fault;
  return fault === undefined ? undefined : extractQboFault({ Fault: fault });
}

/** Map a 2xx body's BatchItemResponse entries back to items by bId. */
function mapResponse(items: BatchItem[], json: unknown): BatchOutcome[] {
  const entries = (json as { BatchItemResponse?: unknown } | undefined)?.BatchItemResponse;
  const byId = new Map<string, Record<string, unknown>>();
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (typeof entry === "object" && entry !== null) {
        const record = entry as Record<string, unknown>;
        if (typeof record.bId === "string") byId.set(record.bId, record);
      }
    }
  }

  return items.map((item, index): BatchOutcome => {
    const entry = byId.get(String(index));
    if (!entry) return { status: "unknown", reason: "QuickBooks returned no result for this record" };
    if (entry.Fault !== undefined || entry.fault !== undefined) {
      const fault = ownFault(entry);
      return fault
        ? { status: "failed", fault }
        : { status: "unknown", reason: "QuickBooks returned an unreadable fault for this record" };
    }
    const saved = entry[item.entity];
    if (typeof saved === "object" && saved !== null) {
      return { status: "ok", entity: saved as Record<string, unknown> };
    }
    return { status: "unknown", reason: "QuickBooks returned neither the record nor a fault for it" };
  });
}

/**
 * Send 1 to 30 writes to QuickBooks as one batch POST and return exactly one
 * outcome per item, in item order. Never throws for a QuickBooks or transport
 * failure; throws only when `items` is empty or longer than 30 (the caller's
 * contract).
 *
 * Classification: a rejected fetch or any 5xx is resent once; a failed resend,
 * in any way, leaves every item unknown. On the first attempt a 401, a 429 or a
 * 4xx without a top-level Fault leaves every item unknown, and a 4xx with a
 * top-level Fault fails every item with it. A 2xx maps entries by `bId`, the
 * item's index.
 */
export async function postBatch(
  client: QuickBooks,
  items: BatchItem[],
  options: PostBatchOptions = {}
): Promise<BatchOutcome[]> {
  if (items.length < 1 || items.length > MAX_BATCH_ITEMS) {
    throw new RangeError(`postBatch takes 1 to ${MAX_BATCH_ITEMS} items, got ${items.length}`);
  }

  const path = `/batch?requestid=${randomUUID()}`;
  const body = {
    BatchItemRequest: items.map((item, index) => ({
      bId: String(index),
      operation: item.operation,
      [item.entity]: item.body,
    })),
  };

  markWriteIssued();
  let response = await attempt(client, path, body);

  if (!response || response.status >= 500) {
    const first = describeAttempt(response);
    await new Promise((resolve) => setTimeout(resolve, options.resendDelayMs ?? DEFAULT_RESEND_DELAY_MS));
    // Resending a write is safe here, and nowhere else in this server, because
    // the resend carries the same requestid and the identical body: the sandbox
    // probe (2026-12-08) showed QuickBooks answering a repeated requestid with
    // the first response and creating nothing. The direct (non-batch) write
    // path sends no requestid, so it never resends.
    response = await attempt(client, path, body);
    if (!response || !isOk(response)) {
      // The first attempt may or may not have been applied, so even a faulted
      // 4xx here does not prove the items failed.
      return allUnknown(items.length, `QuickBooks answered ${first}, and the resend got ${describeAttempt(response)}`);
    }
    return mapResponse(items, response.json);
  }

  const { status, json } = response;
  if (isOk(response)) return mapResponse(items, json);

  if (status === 401 || status === 429) {
    return allUnknown(items.length, `QuickBooks answered HTTP ${status}`);
  }
  if (status >= 400 && status < 500) {
    const fault = ownFault(json);
    if (fault) return items.map(() => ({ status: "failed", fault }));
  }
  return allUnknown(items.length, `QuickBooks answered HTTP ${status} without a fault`);
}
