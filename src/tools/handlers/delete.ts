// Handler for deleting QuickBooks entities

import QuickBooks from "node-quickbooks";
import { promisify, promisifyWrite } from "../../client/index.js";
import { formatDollars, toCents } from "../../utils/index.js";
import { runRecords, type RecordPlan, type RecordSpec, type RecordsArgs, type ToolResult } from "../records.js";

type EntityType = "journal_entry" | "bill" | "invoice" | "deposit" | "sales_receipt" | "expense" | "vendor_credit" | "bill_payment" | "purchase_order" | "attachable";

interface EntityConfig {
  /** QuickBooks resource name, which a batch delete sends the body under. */
  resource: string;
  getMethod: string;
  deleteMethod: string;
  label: string;
  formatSummary: (entity: Record<string, unknown>) => string;
}

const ENTITY_CONFIG: Record<EntityType, EntityConfig> = {
  journal_entry: {
    resource: "JournalEntry",
    getMethod: "getJournalEntry",
    deleteMethod: "deleteJournalEntry",
    label: "Journal Entry",
    formatSummary: (e) => {
      const lines = [`Journal Entry #${e.Id}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Journal no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  bill: {
    resource: "Bill",
    getMethod: "getBill",
    deleteMethod: "deleteBill",
    label: "Bill",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Bill #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DueDate) lines.push(`  Due: ${e.DueDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  invoice: {
    resource: "Invoice",
    getMethod: "getInvoice",
    deleteMethod: "deleteInvoice",
    label: "Invoice",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Invoice #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DueDate) lines.push(`  Due: ${e.DueDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.Balance != null) lines.push(`  Balance: $${formatDollars(toCents(e.Balance as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  deposit: {
    resource: "Deposit",
    getMethod: "getDeposit",
    deleteMethod: "deleteDeposit",
    label: "Deposit",
    formatSummary: (e) => {
      const acct = (e.DepositToAccountRef as Record<string, string>)?.name || "(unknown account)";
      const lines = [`Deposit #${e.Id} — to ${acct}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  sales_receipt: {
    resource: "SalesReceipt",
    getMethod: "getSalesReceipt",
    deleteMethod: "deleteSalesReceipt",
    label: "Sales Receipt",
    formatSummary: (e) => {
      const customer = (e.CustomerRef as Record<string, string>)?.name || "(no customer)";
      const lines = [`Sales Receipt #${e.Id} — ${customer}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  expense: {
    resource: "Purchase",
    getMethod: "getPurchase",
    deleteMethod: "deletePurchase",
    label: "Expense",
    formatSummary: (e) => {
      const payee = (e.EntityRef as Record<string, string>)?.name || "(no payee)";
      const lines = [`Expense #${e.Id} — ${payee}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.PaymentType) lines.push(`  Payment type: ${e.PaymentType}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  bill_payment: {
    resource: "BillPayment",
    getMethod: "getBillPayment",
    deleteMethod: "deleteBillPayment",
    label: "Bill Payment",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Bill Payment #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.PayType) lines.push(`  Pay type: ${e.PayType}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  vendor_credit: {
    resource: "VendorCredit",
    getMethod: "getVendorCredit",
    deleteMethod: "deleteVendorCredit",
    label: "Vendor Credit",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Vendor Credit #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  purchase_order: {
    resource: "PurchaseOrder",
    getMethod: "getPurchaseOrder",
    deleteMethod: "deletePurchaseOrder",
    label: "Purchase Order",
    formatSummary: (e) => {
      const vendor = (e.VendorRef as Record<string, string>)?.name || "(no vendor)";
      const lines = [`Purchase Order #${e.Id} — ${vendor}`];
      lines.push(`  Date: ${e.TxnDate}`);
      if (e.DocNumber) lines.push(`  Ref no.: ${e.DocNumber}`);
      if (e.POStatus) lines.push(`  Status: ${e.POStatus}`);
      if (e.TotalAmt != null) lines.push(`  Total: $${formatDollars(toCents(e.TotalAmt as number))}`);
      if (e.PrivateNote) lines.push(`  Memo: ${e.PrivateNote}`);
      return lines.join("\n");
    },
  },
  attachable: {
    resource: "Attachable",
    getMethod: "getAttachable",
    deleteMethod: "deleteAttachable",
    label: "Attachment",
    formatSummary: (e) => {
      const linkedEntity = (e.AttachableRef as Array<{ EntityRef?: { type?: string; value?: string } }>)?.[0]?.EntityRef;
      const linked = linkedEntity?.type && linkedEntity?.value ? `linked to ${linkedEntity.type} #${linkedEntity.value}` : "(not linked to any entity)";
      return `Attachment "${e.FileName}" — ${linked}`;
    },
  },
};

const VALID_TYPES = Object.keys(ENTITY_CONFIG).join(", ");

/** The delete_entity call, as another tool's result tells the caller to make it. */
export function deleteEntityCall(entityType: EntityType, id: string): string {
  return `delete_entity (records: [{ entity_type: "${entityType}", id: "${id}" }], confirm: true)`;
}

/**
 * The body QBO wants for `?operation=delete`: the Id and the SyncToken, nothing
 * else.
 *
 * This has to be built by hand because node-quickbooks' `delete` branches on its
 * argument. Given an object it posts that object as-is; given a bare id string
 * it re-reads the entity and posts the *whole* entity back. The echoed body is
 * what breaks the delete: a read includes read-only JAXB extension blocks (a
 * Purchase carries `PurchaseEx`, whose entries name `javax.xml.bind` scopes) that
 * QBO emits but refuses to accept as input, so the round trip fails validation
 * with an HTTP 400. Sending the minimal object avoids the echo entirely, and
 * does so for every entity type — the extension blocks differ per entity but the
 * hazard does not.
 */
export function buildDeleteBody(entity: Record<string, unknown> | undefined, id: string, label: string): { Id: string; SyncToken: string } {
  const entityId = entity?.Id != null ? String(entity.Id).trim() : "";
  if (!entityId) {
    throw new Error(`Could not load ${label} #${id} to delete — QuickBooks returned no Id for it.`);
  }

  // A SyncToken is mandatory on delete. QBO always returns one on a read, but if
  // it ever comes back blank, "0" (the value a newly created entity carries) is
  // the safe guess: a stale token is rejected outright with a fault, so a wrong
  // guess fails loudly rather than deleting anything unexpected.
  const rawToken = entity?.SyncToken;
  const syncToken = rawToken != null && String(rawToken).trim() !== "" ? String(rawToken).trim() : "0";

  return { Id: entityId, SyncToken: syncToken };
}

type DeleteRecord = { entity_type: string; id: string };

function configFor(entityType: string): EntityConfig {
  const config = ENTITY_CONFIG[entityType as EntityType];
  if (!config) {
    throw new Error(`Invalid entity_type "${entityType}". Must be one of: ${VALID_TYPES}`);
  }
  return config;
}

async function planDeleteEntity(client: QuickBooks, record: DeleteRecord): Promise<RecordPlan> {
  const { entity_type, id } = record;
  const config = configFor(entity_type);

  // Both paths need the entity: the preview to describe it, the delete to read
  // its SyncToken. One read serves whichever path runs.
  const entity = await promisify<Record<string, unknown>>((cb) =>
    (client as any)[config.getMethod](id, cb)
  );

  // The minimal body, so node-quickbooks forwards it untouched instead of
  // re-reading and echoing the full entity.
  const body = buildDeleteBody(entity, id, config.label);

  const preview = (): string => {
    const summary = config.formatSummary(entity);
    return `${summary}\n\nThis will permanently delete this ${config.label.toLowerCase()}. Call again with confirm=true to delete.`;
  };

  const send = (qb: QuickBooks) =>
    promisifyWrite<Record<string, unknown>>((cb) =>
      (qb as any)[config.deleteMethod](body, cb)
    );

  const report = () => ({ text: `Deleted ${config.label} #${id}.` });

  const identify = () => `${config.label} #${id}`;

  return { body, preview, send, report, identify };
}

const deleteEntitySpec: RecordSpec<DeleteRecord> = {
  entity: (record) => configFor(record.entity_type).resource,
  operation: "delete",
  gate: "confirm",
  plan: planDeleteEntity,
};

/** delete_entity: one or several entities, of any supported types (see runRecords). */
export function handleDeleteEntity(client: QuickBooks, args: RecordsArgs): Promise<ToolResult> {
  return runRecords(client, args, deleteEntitySpec);
}
