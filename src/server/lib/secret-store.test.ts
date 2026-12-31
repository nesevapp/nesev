import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIL_PASSWORD_MAX_LENGTH } from "../../shared/mail-inbox";
import { createSecretStore, mailSecretName, MemorySecretStore, SecretStoreError, type SecretProcessRunner, type SystemSecrets } from "./secret-store";

// Fake runners only: these tests must never reach the real keychain or Bun.secrets.

const root = mkdtempSync(join(tmpdir(), "nesev-secret-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NAME = "a".repeat(64);
const PASSWORD = "Geheim-äöü€-🔑 \"x\" $(y)";

/** Behaves like /usr/bin/security as measured, incl. the missing newline: exit 0 and nothing written. */
function fakeKeychain() {
  const entries = new Map<string, string>();
  const calls: { cmd: string[]; stdin: string | null }[] = [];
  let running = 0;
  let maxRunning = 0;
  const run = (cmd: string[], stdin: string | null) => {
    if (cmd[1] === "-i") {
      const m = /^add-generic-password -U -s (\S+) -a (\S+) -w (\S+)\n$/.exec(stdin ?? "");
      if (m) entries.set(`${m[1]}/${m[2]}`, m[3]!);
      return { exitCode: 0, stdout: "" };
    }
    const key = `${cmd[cmd.indexOf("-s") + 1]}/${cmd[cmd.indexOf("-a") + 1]}`;
    if (!entries.has(key)) return { exitCode: 44, stdout: "" };
    if (cmd[1] === "delete-generic-password") {
      entries.delete(key);
      return { exitCode: 0, stdout: "keychain: ..." };
    }
    return { exitCode: 0, stdout: `${entries.get(key)}\n` };
  };
  const spawn: SecretProcessRunner = (cmd, stdin) => {
    calls.push({ cmd, stdin });
    maxRunning = Math.max(maxRunning, ++running);
    return {
      result: Bun.sleep(1).then(() => {
        running--;
        return run(cmd, stdin);
      }),
      kill: () => {},
    };
  };
  return { spawn, entries, calls, maxRunning: () => maxRunning };
}

const darwin = (spawn: SecretProcessRunner, timeoutMs?: number) => createSecretStore({ platform: "darwin", spawn, timeoutMs });
const exits = (exitCode: number, stdout = ""): SecretProcessRunner => () => ({ result: Promise.resolve({ exitCode, stdout }), kill: () => {} });

async function errorOf(p: Promise<unknown>): Promise<SecretStoreError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SecretStoreError);
  return err as SecretStoreError;
}

describe("mailSecretName", () => {
  test("depends on data dir (real path), host (any case) and user", () => {
    const a = join(root, "a");
    const b = join(root, "b");
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, join(root, "link"));
    const name = mailSecretName(a, "imap.example.com", "max@example.com");
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(mailSecretName(join(root, "link"), "IMAP.Example.com", "max@example.com")).toBe(name);
    expect(mailSecretName(b, "imap.example.com", "max@example.com")).not.toBe(name);
    expect(mailSecretName(a, "imap.example.com", "Max@example.com")).not.toBe(name);
    // the border between host and user counts
    expect(mailSecretName(a, "ab", "c")).not.toBe(mailSecretName(a, "a", "bc"));
  });
});

describe("macOS keychain", () => {
  test("set, get, overwrite, delete; the secret is never an argument", async () => {
    const k = fakeKeychain();
    const store = darwin(k.spawn);
    expect(await store.get(NAME)).toBeNull();
    await store.set(NAME, PASSWORD);
    expect(await store.get(NAME)).toBe(PASSWORD);
    await store.set(NAME, "neu");
    expect(await store.get(NAME)).toBe("neu");
    await store.delete(NAME);
    expect(await store.get(NAME)).toBeNull();
    await store.delete(NAME); // missing: fine

    const write = k.calls.find((c) => c.stdin)!;
    const encoded = Buffer.from(PASSWORD).toString("base64");
    expect(write).toEqual({
      cmd: ["/usr/bin/security", "-i"],
      stdin: `add-generic-password -U -s app.nesev.imap -a ${NAME} -w ${encoded}\n`,
    });
    for (const { cmd } of k.calls) {
      expect(cmd[0]).toBe("/usr/bin/security");
      expect(cmd.join(" ")).not.toContain(encoded);
      expect(cmd.join(" ")).not.toContain(PASSWORD);
    }
  });

  test("success without a stored entry, or with another value, is an error", async () => {
    const nothingWritten: SecretProcessRunner = (cmd) => exits(cmd[1] === "-i" ? 0 : 44)(cmd, null);
    expect((await errorOf(darwin(nothingWritten).set(NAME, "x"))).kind).toBe("failed");
    const other: SecretProcessRunner = (cmd) => exits(0, cmd[1] === "-i" ? "" : `${Buffer.from("alt").toString("base64")}\n`)(cmd, null);
    expect((await errorOf(darwin(other).set(NAME, "neu"))).kind).toBe("failed");
  });

  test("refuses empty and too long values and unsafe names without starting a process", async () => {
    const k = fakeKeychain();
    const store = darwin(k.spawn);
    await errorOf(store.set(NAME, ""));
    await errorOf(store.set(NAME, "x".repeat(MAIL_PASSWORD_MAX_LENGTH + 1)));
    for (const name of ["", "a b", "a\ndelete-keychain", "-w"]) await errorOf(store.get(name));
    expect(k.calls).toEqual([]);
    await store.set(NAME, "€".repeat(MAIL_PASSWORD_MAX_LENGTH));
    expect(await store.get(NAME)).toBe("€".repeat(MAIL_PASSWORD_MAX_LENGTH));
  });

  test("all stores of the process run one operation at a time, also after a failure", async () => {
    const k = fakeKeychain();
    const [a, b] = [darwin(k.spawn), darwin(k.spawn)];
    await Promise.all([a.set(NAME, "1"), errorOf(b.set(NAME, "")), b.set("b", "2"), a.get(NAME), b.delete("b")]);
    expect(k.maxRunning()).toBe(1);
    expect(await b.get(NAME)).toBe("1");
  });

  test("no answer: the process is killed, 'locked', no second try", async () => {
    let started = 0;
    let killed = 0;
    const hangs: SecretProcessRunner = () => (started++, { result: new Promise(() => {}), kill: () => void killed++ });
    expect((await errorOf(darwin(hangs, 5).set(NAME, "x"))).kind).toBe("locked");
    expect([started, killed]).toEqual([1, 1]);
    // the queue is free again
    expect(await darwin(fakeKeychain().spawn).get(NAME)).toBeNull();
  });

  test("exit codes; errors never contain the secret or the output", async () => {
    const encoded = Buffer.from(PASSWORD).toString("base64");
    const cases: [SecretProcessRunner, string][] = [
      [exits(1, encoded), "failed"],
      [exits(45, encoded), "failed"],
      [exits(36, encoded), "locked"],
      [exits(128, encoded), "locked"],
      [() => ({ result: Promise.reject(new Error(encoded)), kill: () => {} }), "unavailable"],
      [
        () => {
          throw new Error(encoded);
        },
        "unavailable",
      ],
    ];
    for (const [spawn, kind] of cases) {
      const store = darwin(spawn);
      for (const op of [() => store.set(NAME, PASSWORD), () => store.get(NAME), () => store.delete(NAME)]) {
        const err = await errorOf(op());
        expect(err.kind).toBe(kind as SecretStoreError["kind"]);
        const shown = Bun.inspect(err) + JSON.stringify(err) + String(err.cause);
        expect(shown).not.toContain(encoded);
        expect(shown).not.toContain(PASSWORD);
      }
    }
    // an entry that isn't ours
    expect((await errorOf(darwin(exits(0, "kein base64!\n")).get(NAME))).kind).toBe("failed");
  });
});

describe("other systems", () => {
  function fakeSecrets() {
    const entries = new Map<string, string>();
    const sets: object[] = [];
    const secrets: SystemSecrets = {
      get: async (o) => entries.get(`${o.service}/${o.name}`) ?? null,
      set: async (o) => {
        sets.push(o);
        entries.set(`${o.service}/${o.name}`, o.value);
      },
      delete: async (o) => entries.delete(`${o.service}/${o.name}`),
    };
    return { secrets, sets };
  }

  test("uses the system's store, on Windows for this computer only", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const f = fakeSecrets();
      const store = createSecretStore({ platform, secrets: f.secrets });
      await store.set(NAME, PASSWORD);
      expect(await store.get(NAME)).toBe(PASSWORD);
      expect(f.sets).toEqual([{ service: "app.nesev.imap", name: NAME, value: PASSWORD, ...(platform === "win32" ? { persist: "local" } : {}) }]);
      await errorOf(store.set(NAME, "")); // would delete the entry
      expect(await store.get(NAME)).toBe(PASSWORD);
      await store.delete(NAME);
      await store.delete(NAME);
      expect(await store.get(NAME)).toBeNull();
    }
  });

  test("missing or failing service: 'unavailable'; no answer: 'locked'", async () => {
    expect((await errorOf(createSecretStore({ platform: "linux", secrets: null }).get(NAME))).kind).toBe("unavailable");
    const failing = async () => {
      throw new Error(`no secret service: ${PASSWORD}`);
    };
    const err = await errorOf(createSecretStore({ platform: "linux", secrets: { get: failing, set: failing, delete: failing } }).set(NAME, PASSWORD));
    expect(err.kind).toBe("unavailable");
    expect(Bun.inspect(err)).not.toContain(PASSWORD);
    const hangs = () => new Promise<never>(() => {});
    const locked = createSecretStore({ platform: "linux", timeoutMs: 5, secrets: { get: hangs, set: hangs, delete: hangs } });
    expect((await errorOf(locked.get(NAME))).kind).toBe("locked");
  });
});

test("MemorySecretStore follows the same rules", async () => {
  const store = new MemorySecretStore();
  await store.set(NAME, "x");
  expect(await store.get(NAME)).toBe("x");
  await errorOf(store.set(NAME, ""));
  await store.delete(NAME);
  await store.delete(NAME);
  expect(await store.get(NAME)).toBeNull();
});
