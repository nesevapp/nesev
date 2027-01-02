import { describe, expect, test } from "bun:test";
import { singleClick } from "./single-click";

/** far apart from the clicks of other tests: the guard is shared by all buttons */
let base = 0;
function setup() {
  base += 1_000_000;
  const done: string[] = [];
  const click = (button: string, at: number, detail = 1) =>
    singleClick(() => done.push(button)).onClick({ timeStamp: base + at, detail, preventDefault: () => {} } as never);
  return { done, click };
}

describe("singleClick", () => {
  test("the second click of a double click does nothing, also on the button that moved under the cursor", () => {
    const { done, click } = setup();
    click("a", 0);
    click("b", 180);
    click("b", 400);
    click("b", 600); // a burst stays one click
    expect(done).toEqual(["a"]);
  });

  test("working through a list goes on", () => {
    const { done, click } = setup();
    for (const [i, button] of ["a", "b", "c"].entries()) click(button, i * 600);
    expect(done).toEqual(["a", "b", "c"]);
  });

  test("a slower double click set in the system counts as one too", () => {
    const { done, click } = setup();
    click("a", 0);
    click("b", 800, 2);
    expect(done).toEqual(["a"]);
  });

  test("a held Enter key clicks once, a held Tab key moves on", () => {
    const { onKeyDown } = singleClick(() => {});
    const press = (key: string, repeat: boolean) => {
      let prevented = false;
      onKeyDown({ key, repeat, preventDefault: () => (prevented = true) } as never);
      return prevented;
    };
    expect([press("Enter", false), press("Enter", true), press("Tab", true)]).toEqual([false, true, false]);
  });
});
