// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { protectNavigation, Recovery } from "../apps/web/app/recovery";

it("guards in-app navigation, Back, Forward and unload until the draft clears", async () => {
  const recovery = new Recovery();
  const navigate = vi.fn();
  const navigation = protectNavigation(recovery, navigate);
  const pop = () =>
    new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
  const go = async (delta: number, blocked = false) => {
    const first = pop();
    history.go(delta);
    await first;
    if (blocked) await pop(); // compensating traversal restores the original entry
  };
  const unload = () => new Event("beforeunload", { cancelable: true });
  try {
    navigation.open("/?project=one");
    navigation.open("/?project=two");
    await go(-1);
    expect(location.search).toBe("?project=one");
    expect(navigate).toHaveBeenCalledTimes(1);
    recovery.draft = {
      user: "me",
      project: "one",
      file: "original",
      path: "main.tex",
      text: "Pending",
      updates: new Map([[1, "encoded"]]),
    };
    expect(navigation.open("/")).toBe(false);
    expect(window.dispatchEvent(unload())).toBe(false);
    await go(-1, true);
    expect(location.search).toBe("?project=one");
    await go(1, true);
    expect(location.search).toBe("?project=one");
    expect(navigate).toHaveBeenCalledTimes(1);
    recovery.draft = undefined;
    expect(window.dispatchEvent(unload())).toBe(true);
    await go(1);
    expect(location.search).toBe("?project=two");
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigation.open("/")).toBe(true);
  } finally {
    navigation.dispose();
    history.replaceState(null, "", "/");
  }
});
