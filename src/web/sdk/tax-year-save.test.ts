import { expect, test } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import type { TaxYearPatch } from "@shared/schemas/tax-year";
import { keys } from "./keys";
import { type TaxYearSave, taxYearSaveOptions } from "./tax-year-save";

const tick = () => new Promise((r) => setTimeout(r));

/** The page as React Query sees it: new options on every render, answers of the server only when `answer` is called. */
function setup() {
  const qc = new QueryClient();
  const sent: { year: number; json: TaxYearPatch; answer: (r: string | Error) => void }[] = [];
  const errors: { message: string; year: number }[] = [];
  const options = () =>
    taxYearSaveOptions<string>({
      qc,
      save: (year, json) =>
        new Promise((resolve, reject) => sent.push({ year, json, answer: (r) => (typeof r === "string" ? resolve(r) : reject(r)) })),
      invalidate: () => {},
      onError: (err, save) => errors.push({ message: err.message, year: save.year }),
    });
  const observer = new MutationObserver<string, Error, TaxYearSave>(qc, options());
  observer.subscribe(() => {});
  return {
    sent,
    errors,
    /** e.g. another year is shown now */
    rerender: () => observer.setOptions(options()),
    save: (year: number, json: TaxYearPatch) => void observer.mutate({ year, json }).catch(() => {}),
    result: (year: number) => qc.getQueryData<string>(keys.tax.yearEnd(year)),
  };
}

test("answers waiting during a year switch are saved for the year they were given for, in order", async () => {
  const p = setup();
  p.rerender();
  p.save(2026, { furnitureCents: 1 });
  p.save(2026, { transitPassCents: 2 });
  await tick();
  p.rerender();
  p.save(2025, { employers: 0 });
  await tick();
  expect(p.sent.length).toBe(1);
  p.sent[0]!.answer("2026 first");
  await tick();
  expect(p.result(2026)).toBe("2026 first");
  p.sent[1]!.answer("2026 second");
  await tick();
  p.sent[2]!.answer("2025");
  await tick();
  expect(p.sent.map(({ year, json }) => ({ year, json }))).toEqual([
    { year: 2026, json: { furnitureCents: 1 } },
    { year: 2026, json: { transitPassCents: 2 } },
    { year: 2025, json: { employers: 0 } },
  ]);
  expect(p.result(2026)).toBe("2026 second");
  expect(p.result(2025)).toBe("2025");
});

test("a refused answer names its own year and doesn't hold up the next one", async () => {
  const p = setup();
  p.rerender();
  p.save(2026, { furnitureCents: 1 });
  p.save(2026, { furnitureCents: 2 });
  await tick();
  p.rerender();
  p.sent[0]!.answer(new Error("gesperrt"));
  await tick();
  expect(p.errors[0]).toMatchObject({ message: "gesperrt", year: 2026 });
  p.sent[1]!.answer("2026");
  await tick();
  expect(p.result(2026)).toBe("2026");
  expect(p.result(2025)).toBeUndefined();
});
