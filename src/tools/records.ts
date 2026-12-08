// The runner every batch-capable write tool goes through. A call carries
// { records: [record, ...], draft } (or confirm for deletes), where each record
// is the tool's flat arguments. The runner plans every record before anything is
// sent, so a bad record never leaves the others half-written: one record goes to
// its entity's direct endpoint exactly as the flat tool did, two or more go as
// one QuickBooks batch POST and each comes back with its own outcome.

import QuickBooks from "node-quickbooks";
import { postBatch, formatBatchFault } from "../client/batch.js";
import type { BatchOutcome } from "../client/batch.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { formatQboError, isAuthFault } from "../utils/errors.js";
import { outputReport } from "../utils/output.js";
import { MAX_RECORDS } from "./record-limits.js";

/** Planners in flight at once: each may read QuickBooks, which throttles per realm. */
const PLAN_CONCURRENCY = 4;

type Entity = Record<string, unknown>;

/** What a write tool returns. */
export type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

/** Everything one record needs to be previewed, sent and reported, built before anything is sent. */
export interface RecordPlan {
  /** The entity body the direct endpoint takes; a batch sends it under the spec's entity name. */
  body: Entity;
  /** The draft (or unconfirmed) preview text for this record alone; async when it looks up a name only a preview shows. */
  preview(): string | Promise<string>;
  /** Send this record alone to its direct endpoint and resolve the saved entity. */
  send(client: QuickBooks): Promise<Entity>;
  /** The result text for the saved entity, with isError when a post-write check failed. */
  report(saved: Entity): { text: string; isError?: boolean };
  /** One line naming the record, for a caller who has to find it in QuickBooks. */
  identify(): string;
}

/** How a write tool plans and sends its records. */
export interface RecordSpec<R extends Entity = Entity> {
  /** QuickBooks resource name ("Bill"), or a function of the record when it varies (delete_entity). */
  entity: string | ((record: R) => string);
  operation: "create" | "update" | "delete";
  /** "draft": sent only when draft is false. "confirm": sent only when confirm is true. */
  gate: "draft" | "confirm";
  /** Resolve names, validate, read the current entity: everything short of writing. */
  plan(client: QuickBooks, record: R): Promise<RecordPlan>;
  /** Rules that span records; each returned string is one refusal. */
  checkAcross?(records: R[], plans: RecordPlan[]): string[];
}

/** The arguments of a batch-capable write tool. */
export interface RecordsArgs {
  /** An array of records, or a JSON string of one (some clients send arrays as strings). */
  records?: unknown;
  draft?: boolean;
  confirm?: boolean;
}

const DONE: Record<RecordSpec["operation"], string> = { create: "created", update: "updated", delete: "deleted" };

/** The records array from `args`, refusing any other shape, an empty list and more than MAX_RECORDS. */
function parseRecords(raw: unknown): Entity[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("records must be an array of records, or a JSON string of one; got a string that is not JSON.");
    }
  }
  if (!Array.isArray(value)) {
    throw new Error("records must be an array of records (each one the tool's arguments, minus draft/confirm).");
  }
  if (value.length === 0) {
    throw new Error("records must hold at least one record.");
  }
  if (value.length > MAX_RECORDS) {
    throw new Error(`records holds ${value.length} records; the limit is ${MAX_RECORDS} per call. Split them across calls.`);
  }
  const notObjects = value.flatMap((r, i) => (typeof r === "object" && r !== null && !Array.isArray(r) ? [] : [i]));
  if (notObjects.length > 0) {
    throw new Error(`Each record must be an object; ${notObjects.map((i) => `records[${i}]`).join(", ")} is not.`);
  }
  return value as Entity[];
}

function entityOf<R extends Entity>(spec: RecordSpec<R>, record: R): string {
  return typeof spec.entity === "function" ? spec.entity(record) : spec.entity;
}

/** Refusals for update and delete records that name the same entity twice. */
function duplicateIds<R extends Entity>(spec: RecordSpec<R>, records: R[]): string[] {
  if (spec.operation === "create") return [];
  const byKey = new Map<string, { id: string; indexes: number[] }>();
  records.forEach((record, index) => {
    if (record.id === undefined || record.id === null) return;
    const id = String(record.id);
    const key = `${entityOf(spec, record)}\u0000${id}`;
    const seen = byKey.get(key) ?? { id, indexes: [] };
    seen.indexes.push(index);
    byKey.set(key, seen);
  });
  return [...byKey.values()]
    .filter((seen) => seen.indexes.length > 1)
    .map(({ id, indexes }) =>
      `${indexes.map((i) => `records[${i}]`).join(", ")} share id ${id}; each record must name a different entity.`
    );
}

function text(value: string, isError?: boolean): ToolResult {
  return { content: [{ type: "text", text: value }], ...(isError && { isError: true }) };
}

/** The draft text for several records: a header, then each preview under "Record n of N". */
async function previewMany(gate: RecordSpec["gate"], operation: RecordSpec["operation"], plans: RecordPlan[]): Promise<string> {
  const count = plans.length;
  const header =
    gate === "confirm"
      ? `PREVIEW: ${count} records, nothing sent. Set confirm: true to ${operation} all ${count} in one batch.`
      : `DRAFT: ${count} records, nothing sent. Set draft: false to ${operation} all ${count} in one batch.`;
  const blocks: string[] = [];
  // One at a time: a preview may query QuickBooks, and the first warms the
  // lookup cache the rest read.
  for (const [i, plan] of plans.entries()) {
    blocks.push(`Record ${i + 1} of ${count}\n${await plan.preview()}`);
  }
  return [header, ...blocks].join("\n\n");
}

interface RecordResult {
  block: string;
  status: BatchOutcome["status"];
  /** Saved and reported without a post-write problem. */
  clean: boolean;
}

/** One record's block after a batch POST. */
function describeOutcome(operation: RecordSpec["operation"], plan: RecordPlan, outcome: BatchOutcome, header: string): RecordResult {
  if (outcome.status === "failed") {
    return {
      block: `${header}: failed, nothing written: ${plan.identify()}\n${formatBatchFault(outcome.fault)}`,
      status: "failed",
      clean: false,
    };
  }
  if (outcome.status === "unknown") {
    return {
      block: `${header}: unknown: ${plan.identify()}\n${outcome.reason}. Check QuickBooks for this record before resending it.`,
      status: "unknown",
      clean: false,
    };
  }
  let report: { text: string; isError?: boolean };
  try {
    report = plan.report(outcome.entity);
  } catch (error) {
    // The record is already written; losing it from the tally would invite a
    // resend that writes it twice. So the failure becomes this record's block.
    report = {
      text: `${plan.identify()} was ${DONE[operation]}, but its result could not be summarized: ${formatQboError(error)}`,
      isError: true,
    };
  }
  return { block: `${header}: ${DONE[operation]}\n${report.text}`, status: "ok", clean: !report.isError };
}

/** The tally line that opens a batch result. */
function tally(operation: RecordSpec["operation"], results: RecordResult[]): string {
  const count = (status: BatchOutcome["status"]) => results.filter((r) => r.status === status).length;
  const [ok, failed, unknown] = [count("ok"), count("failed"), count("unknown")];
  const total = results.length;
  if (unknown === total) {
    return (
      `Batch ${operation}: the outcome of all ${total} records is unknown. ` +
      "Check each one in QuickBooks before resending any of them."
    );
  }
  const counts = `${ok} ${DONE[operation]}, ${failed} failed, ${unknown} unknown`;
  const advice =
    failed > 0 && unknown > 0
      ? ` Resend only the failed records; check the unknown ${unknown === 1 ? "one" : "ones"} in QuickBooks first.`
      : failed > 0
        ? " Resend only the failed records."
        : unknown > 0
          ? ` Check the unknown ${unknown === 1 ? "one" : "ones"} in QuickBooks before resending.`
          : "";
  return `Batch ${operation}: ${counts}.${advice}`;
}

/**
 * Run a batch-capable write tool: validate the records shape, plan every record
 * (at most 4 at once), run the cross-record checks, then preview or send.
 *
 * Nothing is sent unless every record planned, every cross-record check passed
 * and the gate is open. One record is sent through `plan.send` and returns its
 * report exactly. Two or more go as one batch POST; the result opens with a
 * tally and holds one block per record, and is isError only when no record
 * ended cleanly saved.
 */
export async function runRecords<R extends Entity>(
  client: QuickBooks,
  args: RecordsArgs,
  spec: RecordSpec<R>
): Promise<ToolResult> {
  const records = parseRecords(args.records) as R[];

  const settled = await mapWithConcurrency(records, PLAN_CONCURRENCY, async (record) => {
    try {
      return { plan: await spec.plan(client, record) };
    } catch (error) {
      return { error };
    }
  });

  if (records.length === 1 && "error" in settled[0]) throw settled[0].error;
  const failures = settled.flatMap((s, index) => ("error" in s ? [{ index, error: s.error }] : []));
  if (failures.length > 0) {
    // An auth fault is the dispatcher's to handle (it refreshes and re-runs the
    // tool), so it must reach it unwrapped rather than as one line of a list.
    const auth = failures.find((f) => isAuthFault(f.error));
    if (auth) throw auth.error;
    const lines = failures.map((f) => `- records[${f.index}]: ${formatQboError(f.error)}`);
    throw new Error(
      [`${failures.length} of ${records.length} records could not be prepared, so nothing was sent:`, ...lines].join("\n")
    );
  }
  const plans = settled.map((s) => (s as { plan: RecordPlan }).plan);

  const refusals = [...duplicateIds(spec, records), ...(spec.checkAcross?.(records, plans) ?? [])];
  if (refusals.length > 0) {
    throw new Error([...refusals, "Nothing was sent."].join("\n"));
  }

  const open = spec.gate === "confirm" ? args.confirm === true : args.draft === false;
  if (!open) {
    return text(await (plans.length === 1 ? plans[0].preview() : previewMany(spec.gate, spec.operation, plans)));
  }

  if (plans.length === 1) {
    const report = plans[0].report(await plans[0].send(client));
    return text(report.text, report.isError);
  }

  const outcomes = await postBatch(
    client,
    plans.map((plan, i) => ({ entity: entityOf(spec, records[i]), operation: spec.operation, body: plan.body }))
  );
  const results = outcomes.map((outcome, i) =>
    describeOutcome(spec.operation, plans[i], outcome, `Record ${i + 1} of ${plans.length}`)
  );
  const summary = [tally(spec.operation, results), ...results.map((r) => r.block)].join("\n\n");
  const raw = outcomes.map((outcome, i) => ({ record: i, identify: plans[i].identify(), ...outcome }));
  // The summary carries every record's outcome; the raw entities are for the
  // stdio temp file only, so HTTP mode does not pay for them in context.
  const result = outputReport(`batch-${spec.operation}`, raw, summary, { includeRaw: false });
  return results.some((r) => r.clean) ? result : { ...result, isError: true };
}
