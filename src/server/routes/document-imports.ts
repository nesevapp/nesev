import { Hono } from "hono";

// Import of earlier invoices from PDF (table document_imports). Implemented by the document-import feature.
const app = new Hono().get("/", (c) => c.json([] as unknown[]));

export default app;
