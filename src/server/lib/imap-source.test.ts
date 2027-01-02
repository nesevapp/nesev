import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createImapConnect, ImapError, type ImapErrorKind, type ImapSession, type ImapTestOverrides, isImapHostname } from "./imap-source";
import { startImapServer, TEST_CERT, TEST_HOST, type TestMail, type TestServerOptions } from "./imap-test/server";

const USER = "billing@shop.example";
const PASSWORD = 'pä"s\\s w0rd';
const MB = 1024 * 1024;

const mails: TestMail[] = [
  { uid: 12, raw: "Subject: third\r\n\r\nthird\r\n", date: " 1-Jan-2027 00:30:00 +0100" },
  { uid: 5, raw: "Subject: first\r\n\r\nfirst\r\n" },
  { uid: 9, raw: Buffer.from([0x53, 0x3a, 0x20, 0xff, 0x00, 0x0d, 0x0a, 0x29, 0x0d, 0x0a, 0x80]) },
];

let cleanup: (() => unknown)[] = [];
const journals: string[][] = [];
/** every message of every error, checked for credentials at the end of each test */
let errorTexts: string[] = [];

// Everything nesev may ever send. ID is exact: no version, no OS.
const ALLOWED = [
  /^(CAPABILITY|LOGIN|AUTHENTICATE PLAIN|NAMESPACE|NOOP|LOGOUT)$/,
  /^ID \("name" "nesev"\)$/,
  /^ENABLE [A-Za-z0-9=() ]+$/,
  /^(LIST|LSUB) "" /,
  /^EXAMINE /,
  /^UID SEARCH UID \d+$/,
  /^UID FETCH (1:\*|\d+) \((UID|INTERNALDATE|RFC822\.SIZE|MODSEQ|BODY\.PEEK\[\]| )+\)$/,
];

afterEach(() => {
  for (const fn of cleanup.reverse()) fn();
  cleanup = [];
  for (const line of journals.splice(0).flat()) expect(ALLOWED.some((re) => re.test(line)) ? "" : line).toBe("");
  for (const text of errorTexts.splice(0)) {
    for (const secret of [USER, "billing", PASSWORD, "w0rd", Buffer.from(PASSWORD).toString("base64")]) expect(text).not.toContain(secret);
  }
});

async function serve(opts: Partial<TestServerOptions> = {}) {
  const server = await startImapServer({ user: USER, password: PASSWORD, folders: { INBOX: { mails: [] }, "Inbox/Rechnungen": { mails, uidValidity: 4294967295 } }, ...opts });
  journals.push(server.journal);
  cleanup.push(() => server.stop());
  return server;
}

type Server = Awaited<ReturnType<typeof serve>>;

const connectTo = (server: { port: number }, o: { host?: string; username?: string; password?: string; signal?: AbortSignal; test?: ImapTestOverrides } = {}) =>
  createImapConnect({ port: server.port, address: "127.0.0.1", ca: TEST_CERT, timeoutMs: 2000, ...o.test })(
    { host: o.host ?? TEST_HOST, username: o.username ?? USER, password: o.password ?? PASSWORD },
    { signal: o.signal },
  );

async function session(server: Server, o: Parameters<typeof connectTo>[1] = {}): Promise<ImapSession> {
  const s = await connectTo(server, o);
  cleanup.push(() => s.close());
  return s;
}

async function open(opts: Partial<TestServerOptions> = {}, o: Parameters<typeof connectTo>[1] = {}) {
  const server = await serve(opts);
  const s = await session(server, o);
  await s.openFolder("Inbox/Rechnungen");
  return { server, s };
}

async function failure(promise: Promise<unknown>): Promise<ImapError> {
  const err = await promise.then(
    (value) => new Error(`resolved: ${JSON.stringify(value)}`),
    (e: unknown) => e,
  );
  if (!(err instanceof ImapError)) throw err;
  errorTexts.push(err.message, String(err.stack), JSON.stringify(err), Bun.inspect(err));
  return err;
}
const kindOf = async (promise: Promise<unknown>): Promise<ImapErrorKind> => (await failure(promise)).kind;

/** Answers matching commands with a refusal. */
const refuse = (command: RegExp, answer: string): Partial<TestServerOptions> => ({
  intercept: ({ tag, line, write }) => {
    if (!command.test(line)) return false;
    write(`${tag} ${answer}\r\n`);
    return true;
  },
});

const logins = (server: Server) => server.journal.filter((line) => /^(LOGIN|AUTHENTICATE)/.test(line)).length;

test("isImapHostname takes DNS names only", () => {
  for (const host of ["imap.example.com", "imappro.mail.example.eu", "IMAP.Example.COM", "xn--mller-kva.example", "mail.xn--p1ai"]) expect([host, isImapHostname(host)]).toEqual([host, true]);
  const bad = ["", "localhost", "imaps://imap.example.com", "imap.example.com:993", "imap.example.com/x", "192.168.0.1", "127.1", "0x7f.0x1", "::1", "[::1]", "imap.example.com."];
  bad.push("a b.example.com", " imap.example.com", "imap.example.com\n", "user@imap.example.com", "-a.example.com", "a..example.com", `${"a".repeat(64)}.example.com`, `${"a.".repeat(130)}com`);
  for (const host of bad) expect([host, isImapHostname(host)]).toEqual([host, false]);
});

describe("reading", () => {
  for (const capabilities of [undefined, "IMAP4rev1 ID AUTH=PLAIN", "IMAP4rev1 IMAP4rev2 ID ENABLE ESEARCH AUTH=PLAIN"]) {
    test(`a whole session, server with ${capabilities ?? "LOGIN"}`, async () => {
      const server = await serve({ capabilities });
      const s = await session(server);
      expect(await s.listFolders()).toEqual([
        { path: "INBOX", inbox: true },
        { path: "Inbox/Rechnungen", inbox: false },
      ]);
      expect(await s.openFolder("Inbox/Rechnungen")).toEqual({ uidValidity: "4294967295", exists: 3 });
      expect(await s.listMessages()).toEqual([
        { uid: 5, internalDate: "2026-12-30T09:00:00.000Z", size: 25 },
        { uid: 9, internalDate: "2026-12-30T09:00:00.000Z", size: 11 },
        { uid: 12, internalDate: "2026-12-31T23:30:00.000Z", size: 25 },
      ]);
      for (const mail of mails) expect(Buffer.from((await s.fetchSource(mail.uid))!)).toEqual(Buffer.from(mail.raw));
      await s.close();
      await s.close();
      expect(server.journal).toContain('ID ("name" "nesev")');
      expect(server.journal.filter((line) => line.startsWith("EXAMINE"))).toHaveLength(1);
      expect(server.journal.at(-1)).toBe("LOGOUT");
      expect(logins(server)).toBe(1);
      expect(server.connections).toBe(1);
    });
  }

  test("folders that can't be opened are not listed", async () => {
    const folders = { INBOX: { mails: [] }, Archiv: { mails: [], flags: "\\HasChildren \\Noselect" }, "Archiv/2026": { mails: [] }, Weg: { mails: [], flags: "\\NonExistent" } };
    const s = await session(await serve({ folders }));
    expect((await s.listFolders()).map((f) => f.path)).toEqual(["INBOX", "Archiv/2026"]);
  });

  test("an empty folder is not fetched", async () => {
    const server = await serve();
    const s = await session(server);
    expect(await s.openFolder("INBOX")).toEqual({ uidValidity: "1", exists: 0 });
    expect(await s.listMessages()).toEqual([]);
    expect(server.journal.some((line) => line.startsWith("UID FETCH"))).toBe(false);
  });

  test("rows the server mixes in are ignored", async () => {
    const { s } = await open({
      intercept: ({ line, write }) => {
        if (line.startsWith("UID FETCH")) write("* 1 FETCH (FLAGS (\\Seen))\r\n* 2 FETCH (UID 77 FLAGS (\\Seen))\r\n* 3 FETCH (UID 9 FLAGS ())\r\n");
      },
    });
    expect((await s.listMessages()).map((m) => m.uid)).toEqual([5, 9, 12]);
    expect(Buffer.from((await s.fetchSource(9))!)).toEqual(Buffer.from(mails[2].raw));
  });

  test("a wrong reported size doesn't shorten the mail", async () => {
    const raw = "x".repeat(300_000);
    const { s } = await open({ folders: { "Inbox/Rechnungen": { mails: [{ uid: 1, raw, size: 260_000 }] } } });
    expect((await s.listMessages())[0].size).toBe(260_000);
    expect((await s.fetchSource(1))!.length).toBe(300_000);
  });

  test("a mail that is gone is null, confirmed by a search", async () => {
    const { server, s } = await open();
    expect(await s.fetchSource(6)).toBeNull();
    expect(server.journal.at(-1)).toBe("UID SEARCH UID 6");
  });

  test("a missing date is an empty string", async () => {
    const { s } = await open({
      intercept: ({ tag, line, write }) => {
        if (!line.startsWith("UID FETCH")) return false;
        write(`* 1 FETCH (UID 5 RFC822.SIZE 3)\r\n${tag} OK done\r\n`);
        return true;
      },
    });
    expect(await s.listMessages()).toEqual([{ uid: 5, internalDate: "", size: 3 }]);
  });
});

describe("refusals never look like an empty mailbox", () => {
  test("LIST", async () => {
    const s = await session(await serve(refuse(/^LIST/, "NO [SERVERBUG] internal")));
    expect(await kindOf(s.listFolders())).toBe("protocol");
    expect(await kindOf(s.openFolder("Inbox/Rechnungen"))).toBe("protocol");
  });

  test("EXAMINE", async () => {
    const examine = async (answer: string) => kindOf((await session(await serve(refuse(/^EXAMINE/, answer)))).openFolder("Inbox/Rechnungen"));
    expect(await examine("NO no such folder")).toBe("folder");
    expect(await examine("NO [TRYCREATE] no such folder")).toBe("folder");
    expect(await examine("NO [UNAVAILABLE] later")).toBe("unavailable");
    expect(await examine("BAD what")).toBe("protocol");
    expect(await examine("OK [READ-WRITE] opened")).toBe("protocol");
  });

  test("a missing folder, also if another one was open before", async () => {
    const { s } = await open();
    expect(await kindOf(s.openFolder("Inbox/Fehlt"))).toBe("folder");
    expect(await kindOf(s.listMessages())).toBe("protocol");
    expect(await kindOf(s.fetchSource(5))).toBe("protocol");
  });

  test("FETCH", async () => {
    const { s } = await open(refuse(/^UID FETCH/, "NO not now"));
    expect(await kindOf(s.listMessages())).toBe("protocol");
    expect(await kindOf(s.fetchSource(5))).toBe("protocol");
    const later = await open(refuse(/^UID FETCH/, "NO [UNAVAILABLE] not now"));
    expect(await kindOf(later.s.fetchSource(5))).toBe("unavailable");
  });

  test("SEARCH after a mail wasn't delivered", async () => {
    for (const answer of ["NO not now", "BAD what", "OK done without a result"]) {
      const { s } = await open(refuse(/^UID SEARCH/, answer));
      expect(await kindOf(s.fetchSource(6))).toBe("protocol");
    }
  });

  test("a mail that is not delivered but still there", async () => {
    const { s } = await open(refuse(/^UID FETCH/, "OK done"));
    expect(await kindOf(s.fetchSource(5))).toBe("protocol");
    const nil = await open({
      intercept: ({ line, write }) => {
        if (line.startsWith("UID FETCH")) write("* 2 FETCH (UID 5 BODY[] NIL)\r\n");
      },
      folders: { "Inbox/Rechnungen": { mails: [{ uid: 5, raw: "" }] } },
    });
    expect(await kindOf(nil.s.fetchSource(5))).toBe("protocol");
  });
});

describe("login", () => {
  for (const capabilities of ["IMAP4rev1 ID", "IMAP4rev1 ID AUTH=PLAIN AUTH=LOGIN"]) {
    test(`a wrong password is tried once (${capabilities})`, async () => {
      const server = await serve({ capabilities, loginRefusal: `[AUTHENTICATIONFAILED] no ${USER} ${PASSWORD}` });
      expect(await kindOf(connectTo(server, { password: `${PASSWORD}x` }))).toBe("auth");
      expect(logins(server)).toBe(1);
      expect(server.connections).toBe(1);
    });
  }

  test("refused for now", async () => {
    for (const code of ["UNAVAILABLE", "INUSE", "LIMIT"]) {
      const server = await serve({ loginRefusal: `[${code}] try later` });
      expect(await kindOf(connectTo(server, { password: "x" }))).toBe("unavailable");
      expect(logins(server)).toBe(1);
    }
  });

  const refused = async (loginRefusal: string) => {
    const server = await serve({ loginRefusal });
    const { kind, unclear } = await failure(connectTo(server, { password: "x" }));
    expect(logins(server)).toBe(1);
    return { kind, unclear };
  };

  test("a temporary problem told in other words: retried, but not without end", async () => {
    for (const answer of [
      "[SERVERBUG] Internal error occurred",
      "[SERVERBUG] LOGIN Server error - Please try again later",
      "[ALERT] Too many simultaneous connections. (Failure)",
      "Too many open sessions for this user",
      "Maximum number of connections from user+IP exceeded",
      "Server error - Please try again later",
      "Temporary authentication failure.",
      "Service temporarily unavailable",
    ]) {
      expect({ answer, ...(await refused(answer)) }).toEqual({ answer, kind: "unavailable", unclear: true });
    }
    for (const answer of ["[UNAVAILABLE] Temporary authentication failure.", "[INUSE] Mailbox is locked", "[LIMIT] Too many connections"]) {
      expect({ answer, ...(await refused(answer)) }).toEqual({ answer, kind: "unavailable", unclear: false });
    }
  });

  test("everything else is the password, also an ALERT or a lock that more tries would prolong", async () => {
    for (const answer of [
      "[ALERT] Please log in via your web browser",
      "[ALERT] Application-specific password required, try again later",
      "[AUTHENTICATIONFAILED] Try again later",
      "Too many failed login attempts, try again later",
      "[ALERT] Account temporarily locked",
      "LOGIN failed",
      "[SERVERBUG] Invalid credentials",
      "[SERVERBUG] x",
      "[CONTACTADMIN] maintenance",
      "[LIMIT] Too many failed login attempts",
      "Authentication failure. Please try again later.",
      "Login error, please try again later",
      "Too many logins, try again later",
      "Too many connections or wrong user",
      "Server error: Login rejected",
      "Temporary lockout in effect",
      "Your IP address is temporarily banned",
      "Login temporarily denied",
      "Server error, Zugangsdaten falsch",
      "Konto gesperrt, try again later",
      "Please try again later",
    ]) {
      expect({ answer, ...(await refused(answer)) }).toEqual({ answer, kind: "auth", unclear: false });
    }
  });

  test("a connection lost during the login says nothing about the password", async () => {
    const server = await serve({ intercept: ({ line, drop }) => line === "LOGIN" && (drop(), true) });
    expect(await kindOf(connectTo(server))).toBe("network");
    expect(server.connections).toBe(1);
  });

  test("missing credentials and bad host names don't connect", async () => {
    const server = await serve();
    expect(await kindOf(connectTo(server, { password: "" }))).toBe("auth");
    expect(await kindOf(connectTo(server, { host: "127.0.0.1" }))).toBe("network");
    expect(server.connections).toBe(0);
  });
});

describe("TLS", () => {
  test("self-signed certificate, wrong host name and old TLS are refused before anything is sent", async () => {
    const server = await serve();
    expect(await kindOf(connectTo(server, { test: { ca: undefined } }))).toBe("tls");
    expect(await kindOf(connectTo(server, { host: "other.nesev.test" }))).toBe("tls");
    const old = await serve({ maxVersion: "TLSv1.1" });
    expect(await kindOf(connectTo(old))).toBe("tls");
    expect([...server.journal, ...old.journal]).toEqual([]);
  });

  test("NODE_TLS_REJECT_UNAUTHORIZED=0 changes nothing", async () => {
    const server = await serve();
    const env = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    expect(await child(server, { env, ca: "" })).toBe("tls\n");
    expect(await child(server, { env, host: "other.nesev.test" })).toBe("tls\n");
    expect(server.journal).toEqual([]);
  });
});

const CERT_FILE = join(import.meta.dir, "imap-test/cert.pem");
async function child(server: Server, o: { env?: Record<string, string>; host?: string; ca?: string } = {}) {
  const args = [o.host ?? TEST_HOST, String(server.port), USER, PASSWORD, o.ca ?? CERT_FILE];
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "imap-test/child.ts"), ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...o.env } });
  const [out, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(0);
  return out;
}

describe("connection", () => {
  test("dropped in the middle of a mail", async () => {
    const { s } = await open({
      intercept: ({ line, write, drop }) => {
        if (!line.includes("BODY.PEEK[]")) return false;
        write("* 2 FETCH (UID 5 BODY[] {5000}\r\nSubject: half a mail\r\n");
        setTimeout(drop, 20);
        return true;
      },
    });
    expect(await kindOf(s.fetchSource(5))).toBe("network");
    expect(await kindOf(s.fetchSource(9))).toBe("network");
  });

  test("dropped in the middle of the list", async () => {
    const { s } = await open({
      intercept: ({ line, write, drop }) => {
        if (!line.startsWith("UID FETCH")) return false;
        write('* 2 FETCH (UID 5 INTERNALDATE "30-Dec-2026 10:00:00 +0100" RFC822.SIZE 25)\r\n');
        setTimeout(drop, 20);
        return true;
      },
    });
    expect(await kindOf(s.listMessages())).toBe("network");
  });

  test("an oversized mail ends the connection, later calls don't blame their own mail", async () => {
    const { s } = await open({ intercept: ({ line, write }) => line.includes("BODY.PEEK[]") && (write(`* 2 FETCH (UID 5 BODY[] {${76 * MB}}\r\n`), true) });
    const err = await failure(s.fetchSource(5));
    expect(err.kind).toBe("protocol");
    expect(err.message).toContain("zu groß");
    expect(await kindOf(s.fetchSource(9))).toBe("network");
  });

  test("a server that stops answering", async () => {
    const { s } = await open({ intercept: ({ line }) => line.startsWith("UID FETCH") }, { test: { timeoutMs: 300 } });
    expect(await kindOf(s.listMessages())).toBe("timeout");
    const silent = await serve({ intercept: ({ line }) => line === "LOGIN" });
    expect(await kindOf(connectTo(silent, { test: { timeoutMs: 300 } }))).toBe("timeout");
  });

  test("nobody listens", async () => {
    const server = await serve();
    server.stop();
    expect(await kindOf(connectTo(server))).toBe("network");
  });

  test("close gives up on a server that doesn't answer LOGOUT", async () => {
    const s = await session(await serve({ intercept: ({ line }) => line === "LOGOUT" }), { test: { timeoutMs: 300 } });
    await s.close();
    expect(await kindOf(s.listFolders())).toBe("network");
  });

  test("an error on the idle connection doesn't end the process", async () => {
    const server = await serve({
      intercept: ({ line, write }) => {
        if (line.startsWith("ENABLE")) setTimeout(() => write(`* 1 FETCH (BODY[] {${999 * MB}}\r\n`), 50);
      },
    });
    expect(await child(server)).toBe("connected\nnetwork\nstill running\n");
  });
});

describe("abort", () => {
  test("before connecting", async () => {
    const server = await serve();
    expect(await kindOf(connectTo(server, { signal: AbortSignal.abort() }))).toBe("aborted");
    expect(server.connections).toBe(0);
  });

  test("during the login and during a fetch", async () => {
    const login = new AbortController();
    const hanging = await serve({ intercept: ({ line }) => line === "LOGIN" && (login.abort(), true) });
    expect(await kindOf(connectTo(hanging, { signal: login.signal }))).toBe("aborted");

    const fetching = new AbortController();
    const { s } = await open({ intercept: ({ line }) => line.startsWith("UID FETCH") && (fetching.abort(), true) }, { signal: fetching.signal });
    expect(await kindOf(s.listMessages())).toBe("aborted");
    expect(await kindOf(s.fetchSource(5))).toBe("aborted");
    await s.close();
  });

  test("after closing it does nothing", async () => {
    const abort = new AbortController();
    const s = await session(await serve(), { signal: abort.signal });
    await s.close();
    abort.abort();
    await s.close();
  });
});
