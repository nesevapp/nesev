import { createImapConnect, ImapError } from "../imap-source";

// Started by imap-source.test.ts for what depends on the whole process: its env and surviving a connection error.
// argv: host, port, user, password, path of the trusted certificate ("" = the system's).
const [host, port, username, password, ca] = process.argv.slice(2);
const connect = createImapConnect({ port: Number(port), address: "127.0.0.1", ca: ca ? await Bun.file(ca).text() : undefined });
try {
  const session = await connect({ host, username, password });
  console.log("connected");
  await Bun.sleep(300); // the server breaks the idle connection
  await session.listFolders().catch((err) => console.log(err instanceof ImapError ? err.kind : "not an ImapError"));
  await session.close();
  console.log("still running");
} catch (err) {
  console.log(err instanceof ImapError ? err.kind : "not an ImapError");
}
