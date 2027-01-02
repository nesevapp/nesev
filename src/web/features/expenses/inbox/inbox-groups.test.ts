import { describe, expect, test } from "bun:test";
import { convertHint, groupByMail } from "./inbox-groups";

const item = (id: number, ...mailIds: number[]) => ({ id, mails: mailIds.map((m) => ({ id: m })) });
const shape = (items: ReturnType<typeof item>[]) => groupByMail(items).map((g) => [g.mailId, g.items.map((i) => i.id)]);

describe("groupByMail", () => {
  test("nothing to group", () => {
    expect(shape([])).toEqual([]);
    expect(shape([item(3), item(2, 7), item(1, 8)])).toEqual([[null, [3]], [null, [2]], [null, [1]]]);
  });
  test("items of one mail stand at the first of them", () => {
    expect(shape([item(5), item(4, 7), item(3), item(2, 7), item(1, 8)])).toEqual([[null, [5]], [7, [4, 2]], [null, [3]], [null, [1]]]);
  });
  test("a file from several mails is listed once and doesn't tie the mails together", () => {
    // 9 = the same terms attached to three invoices
    const groups = shape([item(1, 11), item(2, 12), item(3, 13), item(9, 11, 12, 13)]);
    expect(groups).toEqual([[11, [1, 9]], [null, [2]], [null, [3]]]);
  });
  test("a file from several mails joins the larger group", () => {
    expect(shape([item(1, 11), item(2, 11, 12), item(3, 12), item(4, 12)])).toEqual([[null, [1]], [12, [2, 3, 4]]]);
  });
});

describe("convertHint", () => {
  test("only with several items of one mail", () => {
    expect(convertHint([])).toBeNull();
    expect(convertHint([item(1, 7)])).toBeNull();
    expect(convertHint([item(1, 7), item(2, 8), item(3), item(4)])).toBeNull();
  });
  test("all from one mail, or some of them", () => {
    expect(convertHint([item(1, 7), item(2, 7)])).toBe("2 Belege aus einer Mail, evtl. dieselbe Zahlung. Jeder Beleg wird eine eigene Ausgabe.");
    expect(convertHint([item(1, 7), item(2, 7), item(3)])).toStartWith("Mehrere der ausgewählten Belege sind aus derselben Mail");
  });
  test("also for items listed in different groups", () => {
    expect(convertHint([item(2, 12), item(9, 11, 12)])).toStartWith("2 Belege aus einer Mail");
  });
});
