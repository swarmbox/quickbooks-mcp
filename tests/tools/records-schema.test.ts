// The input schemas of the batch-capable write tools: { records, draft } (or
// confirm for the delete), where one record is the tool's flat arguments.

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { toolDefinitions } from "../../src/tools/definitions.js";
import { MAX_RECORDS } from "../../src/tools/record-limits.js";
import type { ToolSchema } from "../../src/tools/validate.js";

const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const EDIT_LINES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

interface FlatTool {
  properties: string[];
  required: string[];
  annotations: Record<string, unknown>;
}

// Each in-scope tool as it was while it still took flat arguments. Written out
// by hand on purpose: derived from the definitions, it could not catch a
// parameter lost in the move under `records`.
const FLAT_TOOLS: Record<string, FlatTool> = {
  create_journal_entry: {
    properties: ["txn_date", "memo", "lines", "draft", "doc_number"],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks journal entry", ...CREATE },
  },
  create_bill: {
    properties: [
      "vendor_name", "vendor_id", "txn_date", "due_date", "sales_term_ref", "department_name",
      "department_id", "ap_account", "memo", "doc_number", "lines", "draft",
    ],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks bill", ...CREATE },
  },
  create_expense: {
    properties: [
      "payment_type", "payment_account", "txn_date", "entity_name", "entity_id", "entity_type",
      "department_name", "department_id", "memo", "doc_number", "lines", "draft",
    ],
    required: ["payment_type", "payment_account", "txn_date", "lines"],
    annotations: { title: "Create QuickBooks expense", ...CREATE },
  },
  create_purchase_order: {
    properties: [
      "vendor_name", "vendor_id", "txn_date", "doc_number", "status", "ship_method", "ship_to",
      "memo", "vendor_message", "lines", "draft",
    ],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks purchase order", ...CREATE },
  },
  create_sales_receipt: {
    properties: [
      "txn_date", "customer_name", "customer_id", "deposit_to_account", "department_name",
      "department_id", "memo", "doc_number", "lines", "draft",
    ],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks sales receipt", ...CREATE },
  },
  create_invoice: {
    properties: [
      "txn_date", "customer_name", "customer_id", "due_date", "department_name", "department_id",
      "memo", "customer_memo", "bill_email", "sales_term_ref", "allow_online_credit_card_payment",
      "allow_online_ach_payment", "doc_number", "lines", "draft",
    ],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks invoice", ...CREATE },
  },
  create_deposit: {
    properties: [
      "deposit_to_account", "txn_date", "lines", "department_name", "department_id", "memo", "draft",
    ],
    required: ["deposit_to_account", "txn_date", "lines"],
    annotations: { title: "Create QuickBooks deposit", ...CREATE },
  },
  create_vendor_credit: {
    properties: [
      "vendor_name", "vendor_id", "txn_date", "department_name", "department_id", "ap_account",
      "memo", "doc_number", "lines", "draft",
    ],
    required: ["txn_date", "lines"],
    annotations: { title: "Create QuickBooks vendor credit", ...CREATE },
  },
  create_bill_payment: {
    properties: [
      "vendor_name", "vendor_id", "payment_account", "txn_date", "memo", "doc_number", "bills",
      "credits", "linked_txns", "draft",
    ],
    required: ["txn_date"],
    annotations: { title: "Create QuickBooks bill payment", ...CREATE },
  },
  create_transfer: {
    properties: ["from_account", "to_account", "amount", "txn_date", "private_note", "draft"],
    required: ["from_account", "to_account", "amount", "txn_date"],
    annotations: { title: "Create QuickBooks transfer", ...CREATE },
  },
  receive_payment: {
    properties: [
      "customer_name", "customer_id", "invoices", "txn_date", "deposit_to_account", "amount",
      "payment_method", "reference_no", "memo", "draft",
    ],
    required: ["invoices", "txn_date"],
    annotations: { title: "Receive QuickBooks customer payment", ...CREATE },
  },
  edit_journal_entry: {
    properties: ["id", "txn_date", "memo", "doc_number", "lines", "draft"],
    required: ["id"],
    annotations: { title: "Edit QuickBooks journal entry", ...EDIT_LINES },
  },
  edit_bill: {
    properties: [
      "id", "vendor_name", "txn_date", "due_date", "sales_term_ref", "memo", "department_name",
      "doc_number", "lines", "draft",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks bill", ...EDIT_LINES },
  },
  edit_expense: {
    properties: [
      "id", "txn_date", "memo", "payment_account", "lines", "department_name", "entity_name",
      "entity_id", "entity_type", "draft",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks expense", ...EDIT_LINES },
  },
  edit_purchase_order: {
    properties: [
      "id", "vendor_name", "vendor_id", "txn_date", "doc_number", "status", "ship_method",
      "ship_to", "memo", "vendor_message", "lines", "draft",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks purchase order", ...EDIT_LINES },
  },
  edit_sales_receipt: {
    properties: [
      "id", "txn_date", "memo", "customer_name", "deposit_to_account", "department_name", "lines",
      "draft",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks sales receipt", ...EDIT_LINES },
  },
  edit_invoice: {
    properties: [
      "id", "txn_date", "due_date", "memo", "customer_memo", "bill_email", "sales_term_ref",
      "allow_online_credit_card_payment", "allow_online_ach_payment", "customer_name",
      "department_name", "lines", "draft",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks invoice", ...EDIT_LINES },
  },
  edit_deposit: {
    properties: [
      "id", "txn_date", "memo", "deposit_to_account", "department_name", "lines", "draft",
      "expected_total",
    ],
    required: ["id"],
    annotations: { title: "Edit QuickBooks deposit", ...EDIT_LINES },
  },
  edit_vendor_credit: {
    properties: ["id", "vendor_name", "txn_date", "memo", "doc_number", "lines", "draft"],
    required: ["id"],
    annotations: { title: "Edit QuickBooks vendor credit", ...EDIT_LINES },
  },
  delete_entity: {
    properties: ["entity_type", "id", "confirm"],
    required: ["entity_type", "id"],
    annotations: { title: "Delete QuickBooks transaction", ...DELETE },
  },
};

type RecordsSchema = ToolSchema & { minItems?: number; maxItems?: number };

function definitionOf(name: string) {
  const definition = toolDefinitions.find((t) => t.name === name);
  assert.ok(definition, `no tool definition named ${name}`);
  return definition;
}

function inputSchemaOf(name: string): ToolSchema {
  return definitionOf(name).inputSchema as unknown as ToolSchema;
}

describe("records-shaped write tool schemas", () => {
  it("schema-in-scope-tools-take-records: each takes records (1 to 30) plus draft, or confirm for the delete", () => {
    assert.equal(MAX_RECORDS, 30);
    for (const name of Object.keys(FLAT_TOOLS)) {
      const schema = inputSchemaOf(name);
      const gate = name === "delete_entity" ? "confirm" : "draft";
      assert.deepEqual(schema.required, ["records"], `${name} required`);
      assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), [gate, "records"].sort(), `${name} properties`);
      const records = schema.properties?.records as RecordsSchema;
      assert.equal(records.type, "array", `${name} records type`);
      assert.equal(records.minItems, 1, `${name} records minItems`);
      assert.equal(records.maxItems, 30, `${name} records maxItems`);
    }

    const takingRecords = toolDefinitions
      .filter((t) => "records" in ((t.inputSchema as unknown as ToolSchema).properties ?? {}))
      .map((t) => t.name);
    assert.deepEqual(takingRecords.sort(), Object.keys(FLAT_TOOLS).sort(), "no other tool takes records");
  });

  it("schema-record-keeps-master-properties: one record is the flat arguments minus draft and confirm", () => {
    for (const [name, flat] of Object.entries(FLAT_TOOLS)) {
      const record = inputSchemaOf(name).properties?.records?.items;
      assert.ok(record, `${name} declares no record schema`);
      assert.equal(record.type, "object", `${name} record type`);
      assert.deepEqual(
        Object.keys(record.properties ?? {}).sort(),
        flat.properties.filter((p) => p !== "draft" && p !== "confirm").sort(),
        `${name} record properties`
      );
      assert.deepEqual(record.required, flat.required, `${name} record required`);
      assert.deepEqual(definitionOf(name).annotations, flat.annotations, `${name} annotations`);
    }
  });
});
