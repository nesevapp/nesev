import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import tls from "node:tls";

// A tiny IMAP server on 127.0.0.1 for tests: answers read commands only and keeps a journal of everything it was
// asked. The certificate next to it is self-signed for TEST_HOST and worthless elsewhere.

export const TEST_HOST = "imap.nesev.test";
export const TEST_CERT = readFileSync(join(import.meta.dir, "cert.pem"), "utf8");
const TEST_KEY = readFileSync(join(import.meta.dir, "key.pem"), "utf8");

export interface TestMail {
  uid: number;
  raw: string | Buffer;
  /** IMAP date-time; default 30-Dec-2026 10:00:00 +0100 */
  date?: string;
  /** RFC822.SIZE; default: the real size */
  size?: number;
}

export interface TestFolder {
  mails: TestMail[];
  flags?: string;
  uidValidity?: number;
}

/** One command as the server received it. */
export interface TestCommand {
  tag: string;
  /** without the tag; credentials are replaced */
  line: string;
  write: (data: string | Buffer) => void;
  /** drops the connection without a goodbye */
  drop: () => void;
}

export interface TestServerOptions {
  user: string;
  password: string;
  folders?: Record<string, TestFolder>;
  capabilities?: string;
  maxVersion?: tls.SecureVersion;
  /** answer to a wrong login, after "NO " */
  loginRefusal?: string;
  /** answers a command itself; return true if it did */
  intercept?: (cmd: TestCommand) => boolean | void;
}

const CAPABILITIES = "IMAP4rev1 ID ENABLE CONDSTORE NAMESPACE COMPRESS=DEFLATE IDLE MOVE SPECIAL-USE";

/** A quoted string or atom; literals arrive as quoted strings (see the reader below). */
function readArgs(text: string): string[] {
  return [...text.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]));
}

export async function startImapServer(opts: TestServerOptions) {
  const folders = opts.folders ?? {};
  /** every command without its tag, in order */
  const journal: string[] = [];
  const sockets = new Set<tls.TLSSocket>();
  let connections = 0;

  const server = tls.createServer({ cert: TEST_CERT, key: TEST_KEY, minVersion: "TLSv1", ...(opts.maxVersion ? { maxVersion: opts.maxVersion } : {}) }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const write = (data: string | Buffer) => void (socket.destroyed || socket.write(data));
    let open: TestFolder | undefined;
    let plainTag = "";

    const login = (tag: string, user: string, password: string) =>
      write(user === opts.user && password === opts.password ? `${tag} OK done\r\n` : `${tag} NO ${opts.loginRefusal ?? "[AUTHENTICATIONFAILED] Invalid credentials"}\r\n`);

    const handle = (full: string) => {
      if (plainTag) {
        const [, user, password] = Buffer.from(full, "base64").toString().split("\0");
        const tag = plainTag;
        plainTag = "";
        return login(tag, user, password);
      }
      const tag = full.slice(0, full.indexOf(" "));
      const cmd = full.slice(tag.length + 1);
      const line = cmd.startsWith("LOGIN ") ? "LOGIN" : cmd;
      journal.push(line);
      if (opts.intercept?.({ tag, line, write, drop: () => socket.destroy() })) return;
      const ok = (untagged = "", code = "") => write(`${untagged}${tag} OK ${code}done\r\n`);

      if (line === "CAPABILITY") return ok(`* CAPABILITY ${opts.capabilities ?? CAPABILITIES}\r\n`);
      if (line.startsWith("ID ")) return ok(`* ID ("name" "test")\r\n`);
      if (line === "LOGIN") {
        const [user, password] = readArgs(cmd.slice(6)).map((s) => Buffer.from(s, "latin1").toString());
        return login(tag, user, password);
      }
      if (line === "AUTHENTICATE PLAIN") {
        plainTag = tag;
        return write("+ \r\n");
      }
      if (line === "NAMESPACE") return ok(`* NAMESPACE (("" "/")) NIL NIL\r\n`);
      if (line.startsWith("ENABLE ")) return ok("* ENABLED CONDSTORE\r\n");
      if (/^(LIST|LSUB) /.test(line)) {
        const pattern = readArgs(line)[2];
        const found = Object.entries(folders).filter(([name]) => pattern === "*" || pattern === name);
        return ok(found.map(([name, f]) => `* ${line.slice(0, 4)} (${f.flags ?? ""}) "/" "${name}"\r\n`).join(""));
      }
      if (line.startsWith("EXAMINE ")) {
        open = folders[readArgs(line)[1]];
        if (!open) return write(`${tag} NO [NONEXISTENT] Unknown Mailbox\r\n`);
        return ok(`* FLAGS (\\Seen)\r\n* ${open.mails.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${open.uidValidity ?? 1}] ok\r\n`, "[READ-ONLY] ");
      }
      if (line.startsWith("UID SEARCH UID ")) {
        const uid = Number(line.slice(15));
        return ok(`* SEARCH${open!.mails.some((m) => m.uid === uid) ? ` ${uid}` : ""}\r\n`);
      }
      if (line.startsWith("UID FETCH ")) {
        const set = line.split(" ")[2];
        open!.mails.forEach((mail, i) => {
          if (set !== "1:*" && Number(set) !== mail.uid) return;
          const raw = Buffer.from(mail.raw);
          const items = [`UID ${mail.uid}`];
          if (line.includes("INTERNALDATE")) items.push(`INTERNALDATE "${mail.date ?? "30-Dec-2026 10:00:00 +0100"}"`);
          if (line.includes("RFC822.SIZE")) items.push(`RFC822.SIZE ${mail.size ?? raw.length}`);
          if (!line.includes("BODY.PEEK[]")) return write(`* ${i + 1} FETCH (${items.join(" ")})\r\n`);
          write(`* ${i + 1} FETCH (${items.join(" ")} BODY[] {${raw.length}}\r\n`);
          write(raw);
          write(")\r\n");
        });
        return ok();
      }
      if (line === "NOOP") return ok();
      if (line === "LOGOUT") {
        write(`* BYE bye\r\n${tag} OK done\r\n`);
        return socket.end();
      }
      write(`${tag} BAD not a read command\r\n`);
    };

    // commands are lines, but an argument may come as a literal: {5}\r\nabcde
    let buffer = "";
    let command = "";
    let literal = -1;
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        if (literal >= 0) {
          if (buffer.length < literal) return;
          command += `"${buffer.slice(0, literal).replace(/["\\]/g, "\\$&")}"`;
          buffer = buffer.slice(literal);
          literal = -1;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const announced = part.match(/\{(\d+)(\+?)\}$/);
        if (announced) {
          command += part.slice(0, announced.index);
          literal = Number(announced[1]);
          if (!announced[2]) write("+ go\r\n");
          continue;
        }
        const full = command + part;
        command = "";
        handle(full);
      }
    });
    write("* OK ready\r\n");
  });
  server.on("connection", () => connections++);
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: (server.address() as AddressInfo).port,
    journal,
    get connections() {
      return connections;
    },
    /** drops every open connection */
    dropAll: () => sockets.forEach((s) => s.destroy()),
    stop() {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}
