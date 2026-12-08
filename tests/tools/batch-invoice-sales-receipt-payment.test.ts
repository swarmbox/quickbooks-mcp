// Several invoices, sales receipts or payments in one call: the handlers take
// { records, draft } and send two or more records as one QuickBooks batch POST.
// fetch is stubbed to answer that POST, so each test reads the request body the
// handler really built. No case triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import * as invoiceHandlers from "../../src/tools/handlers/invoice.js";
import * as salesReceiptHandlers from "../../src/tools/handlers/sales-receipt.js";
import * as paymentHandlers from "../../src/tools/handlers/payment.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";
import { departmentFinders } from "./department-fixtures.js";
import { oneRecord } from "./records-helpers.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, unknown>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const createInvoice = invoiceHandlers.handleCreateInvoice as unknown as RecordsHandler;
const editInvoice = invoiceHandlers.handleEditInvoice as unknown as RecordsHandler;
const createSalesReceipt = salesReceiptHandlers.handleCreateSalesReceipt as unknown as RecordsHandler;
const editSalesReceipt = salesReceiptHandlers.handleEditSalesReceipt as unknown as RecordsHandler;
const receivePayment = paymentHandlers.handleReceivePayment as unknown as RecordsHandler;

// What qboSend reads off the client to build the batch POST.
const REST = { endpoint: "https://qbo.test/v3/company/", realmId: "123", minorversion: 75, token: "SECRET-TOKEN-VALUE" };

const NORTH = { value: "20", name: "North Depot" };
const SOUTH = { value: "21", name: "South Depot" };
const CUSTOMERS = [NORTH, SOUTH].map((c) => ({ Id: c.value, DisplayName: c.name }));
const ITEMS = [
  { Id: "30", Name: "Widget", FullyQualifiedName: "Widget" },
  { Id: "31", Name: "Gadget", FullyQualifiedName: "Gadget" },
];

const itemLine = {
  Id: "1",
  LineNum: 1,
  Amount: 100,
  DetailType: "SalesItemLineDetail",
  SalesItemLineDetail: { ItemRef: { value: "30", name: "Widget" }, Qty: 1, UnitPrice: 100 },
};

/** A stored invoice or sales receipt: the two share every field these edits read. */
const stored = (id: string, syncToken: string, customer: typeof NORTH) => ({
  Id: id,
  SyncToken: syncToken,
  TxnDate: "2026-01-15",
  CustomerRef: customer,
  Line: [itemLine],
});

const INVOICES: Record<string, Rec> = { "800": stored("800", "3", NORTH), "810": stored("810", "7", SOUTH) };
const SALES_RECEIPTS: Record<string, Rec> = { "900": stored("900", "2", NORTH), "910": stored("910", "5", SOUTH) };

/** Open invoices of one customer, for receive_payment to settle. */
const OPEN_INVOICES: Record<string, Rec> = {
  "100": { Id: "100", DocNumber: "INV-1", TxnDate: "2026-01-02", Balance: 200, CustomerRef: NORTH },
  "101": { Id: "101", DocNumber: "INV-2", TxnDate: "2026-01-03", Balance: 300, CustomerRef: NORTH },
};

/** The rows whose name or Id the query's first criterion asks for. */
const matching = <T extends { Id: string }>(rows: T[], nameField: keyof T, criteria: unknown): T[] => {
  const [{ field, value }] = criteria as Array<{ field: string; value: string }>;
  return rows.filter((row) => (field === "Id" ? row.Id : row[nameField]) === value);
};

// `direct` records every body sent to an entity's own endpoint, which is what
// one record uses and a batch must not.
function fakeClient(invoices: Record<string, Rec> = INVOICES) {
  const direct: Rec[] = [];
  const list = (key: string, rows: unknown[]) => ({ QueryResponse: { [key]: rows } });
  const write = (body: Rec, cb: Callback<unknown>) => {
    direct.push(body);
    cb(null, { Id: String(body.Id ?? "950"), SyncToken: "9" });
  };
  const read = (table: Record<string, Rec>) => (id: string, cb: Callback<unknown>) =>
    table[id] ? cb(null, structuredClone(table[id])) : cb(new Error(`no stored record ${id}`), undefined);
  const client = {
    ...REST,
    ...departmentFinders(),
    findCustomers: (criteria: unknown, cb: Callback<unknown>) =>
      cb(null, list("Customer", matching(CUSTOMERS, "DisplayName", criteria))),
    findItems: (criteria: unknown, cb: Callback<unknown>) =>
      cb(null, list("Item", matching(ITEMS, "Name", criteria))),
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", [])),
    getInvoice: read(invoices),
    getSalesReceipt: read(SALES_RECEIPTS),
    createInvoice: write,
    updateInvoice: write,
    createSalesReceipt: write,
    updateSalesReceipt: write,
    createPayment: write,
  } as unknown as QuickBooks;
  return { client, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/** Answer every batch POST as fully saved under `entity`, and record each request. */
function stubBatch(entity: string): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item, index) => ({
      bId: item.bId,
      [entity]: { Id: String(951 + index), SyncToken: "9" },
    }));
    return new Response(JSON.stringify({ BatchItemResponse }), { status: 200 });
  }) as unknown as typeof fetch;
  return seen;
}

/** A body as it looks on the wire (JSON drops undefined fields). */
const wire = (body: Rec): Rec => JSON.parse(JSON.stringify(body)) as Rec;

/** The body each record sends on its own, taken from one-record calls to the direct endpoint. */
async function singleCallBodies(handler: RecordsHandler, records: Rec[], invoices?: Record<string, Rec>): Promise<Rec[]> {
  const bodies: Rec[] = [];
  for (const record of records) {
    const { client, direct } = fakeClient(invoices);
    await handler(client, oneRecord({ ...record, draft: false }));
    assert.equal(direct.length, 1);
    bodies.push(wire(direct[0]));
  }
  return bodies;
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

/**
 * The shape every two-record call shares: one batch POST of the two bodies the
 * records send on their own, nothing sent directly, and one block per record.
 * Resolves the posted items for the caller's own checks.
 */
async function assertBatch(options: {
  handler: RecordsHandler;
  entity: string;
  operation: "create" | "update";
  records: Rec[];
  heading: string;
  invoices?: Record<string, Rec>;
}): Promise<Rec[]> {
  const { handler, entity, operation, records, heading, invoices } = options;
  const bodies = await singleCallBodies(handler, records, invoices);
  const { client, direct } = fakeClient(invoices);
  const seen = stubBatch(entity);

  const result = await handler(client, { records, draft: false });

  assert.equal(seen.length, 1);
  assert.match(seen[0].path, /\/batch$/);
  const { items } = seen[0];
  assert.deepEqual(
    items,
    bodies.map((body, index) => ({ bId: String(index), operation, [entity]: body }))
  );
  assert.equal(direct.length, 0);

  const text = textOf(result);
  assert.ok(!result.isError, text);
  const done = operation === "create" ? "created" : "updated";
  assert.ok(text.includes(`2 ${done}, 0 failed, 0 unknown`), text);
  assert.equal(occurrences(text, heading), 2, text);
  return items;
}

/** The sparse-update fields of each item's `entity` body. */
const sparseFields = (items: Rec[], entity: string) =>
  items.map((item) => {
    const { Id, SyncToken, sparse } = item[entity] as Rec;
    return { Id, SyncToken, sparse };
  });

const customersOf = (items: Rec[], entity: string) => items.map((item) => (item[entity] as Rec).CustomerRef);

const CREATE_RECORDS = [
  { customer_name: "North Depot", txn_date: "2026-01-15", memo: "first", lines: [{ item_name: "Widget", amount: 100 }] },
  { customer_name: "South Depot", txn_date: "2026-01-16", doc_number: "S-2", lines: [{ item_name: "Gadget", qty: 2, unit_price: 100 }] },
];

beforeEach(() => {
  clearLookupCache();
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("create_invoice with several records", () => {
  it("invoice-create-batch: two records go as one batch POST of two Invoice creates", async () => {
    const items = await assertBatch({
      handler: createInvoice,
      entity: "Invoice",
      operation: "create",
      records: CREATE_RECORDS,
      heading: "Invoice Created!",
    });
    assert.deepEqual(customersOf(items, "Invoice"), [NORTH, SOUTH]);
  });
});

describe("edit_invoice with several records", () => {
  it("invoice-edit-batch: two records go as one batch POST of sparse Invoice updates with their SyncTokens", async () => {
    const items = await assertBatch({
      handler: editInvoice,
      entity: "Invoice",
      operation: "update",
      records: [
        { id: "800", memo: "first" },
        { id: "810", lines: [{ line_id: "1", amount: 200 }] },
      ],
      heading: "updated successfully.",
    });
    assert.deepEqual(sparseFields(items, "Invoice"), [
      { Id: "800", SyncToken: "3", sparse: true },
      { Id: "810", SyncToken: "7", sparse: true },
    ]);
  });
});

describe("create_sales_receipt with several records", () => {
  it("sales-receipt-create-batch: two records go as one batch POST of two SalesReceipt creates", async () => {
    const items = await assertBatch({
      handler: createSalesReceipt,
      entity: "SalesReceipt",
      operation: "create",
      records: CREATE_RECORDS,
      heading: "Sales Receipt Created!",
    });
    assert.deepEqual(customersOf(items, "SalesReceipt"), [NORTH, SOUTH]);
  });
});

describe("edit_sales_receipt with several records", () => {
  it("sales-receipt-edit-batch: two records go as one batch POST of sparse SalesReceipt updates with their SyncTokens", async () => {
    const items = await assertBatch({
      handler: editSalesReceipt,
      entity: "SalesReceipt",
      operation: "update",
      records: [
        { id: "900", memo: "first" },
        { id: "910", lines: [{ line_id: "1", amount: 200 }] },
      ],
      heading: "updated successfully.",
    });
    assert.deepEqual(sparseFields(items, "SalesReceipt"), [
      { Id: "900", SyncToken: "2", sparse: true },
      { Id: "910", SyncToken: "5", sparse: true },
    ]);
  });
});

describe("receive_payment with several records", () => {
  it("payment-receive-batch: two records go as one batch POST of two Payment creates", async () => {
    const items = await assertBatch({
      handler: receivePayment,
      entity: "Payment",
      operation: "create",
      records: [
        { customer_name: "North Depot", txn_date: "2026-01-15", invoices: [{ invoice_id: "100" }] },
        { customer_name: "North Depot", txn_date: "2026-01-16", invoices: [{ invoice_id: "101", amount: 100 }] },
      ],
      heading: "Payment Received!",
      invoices: OPEN_INVOICES,
    });
    assert.deepEqual(
      items.map((item) => (item.Payment as Rec).TotalAmt),
      [200, 100]
    );
  });
});
