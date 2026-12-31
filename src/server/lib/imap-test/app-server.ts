import { MailInbox } from "../../services/mail-inbox";
import { createImapConnect } from "../imap-source";
import { MemorySecretStore } from "../secret-store";
import { TEST_CERT } from "./server";

// Started by routes/mail-inbox.test.ts: the real app on a free port, on the data dir from the env, with passwords in
// memory only. argv: port of the IMAP test server, or nothing = the mail service is not started, as in the MCP process.
// The first line on stdout is the app's port.
if (!process.env.NESEV_DATA_DIR || !process.env.NESEV_CONFIG_DIR) throw new Error("NESEV_DATA_DIR and NESEV_CONFIG_DIR must be set");
const { app } = await import("../../app");
const { db } = await import("../../db");

const imapPort = Number(process.argv[2] ?? 0);
if (imapPort) {
  const inbox = new MailInbox(db, {
    connect: createImapConnect({ port: imapPort, address: "127.0.0.1", ca: TEST_CERT }),
    secretStore: new MemorySecretStore(),
    // no schedule: the test decides when to fetch
    timers: { setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {} },
  });
  (globalThis as { [key: symbol]: unknown })[Symbol.for("nesev.mailInbox")] = inbox;
  inbox.start();
}
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
console.log(server.port);
