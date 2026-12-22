// The frontend's only way to talk to the API. Features import from "@/sdk" (or "@/sdk/<resource>").
// Each resource module exports `<resource>Api` (plain async functions), its response/input types,
// query options and mutation hooks. Query keys live in keys.ts, cross-resource invalidation in invalidate.ts.
export { apiErrorMessage, isConflict } from "./client";
export { keys } from "./keys";
export { useInvalidate, type Change } from "./invalidate";
export * from "./files";
export * from "./pdf";
export * from "./settings";
export * from "./setup";
export * from "./update";
export * from "./units";
export * from "./clients";
export * from "./articles";
export * from "./documents";
export * from "./einvoice";
export * from "./templates";
export * from "./reminders";
export * from "./recurring";
export * from "./forecast";
export * from "./dashboard";
export * from "./export";
export * from "./expenses";
export * from "./receipts";
export * from "./receipt-inbox";
export * from "./document-imports";
export * from "./bank";
export * from "./tax";
export * from "./tax-filings";
export * from "./tax-years";
export * from "./u1";
export * from "./e1a";
export * from "./year-checklist";
export * from "./tax-status";
export * from "./recurring-expenses";
export * from "./assets";
export * from "./search";
export * from "./chat";
export * from "./voice";
