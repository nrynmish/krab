import { notify } from "./ui";

export type Identity = { user: string; project: string; file: string };
export type Draft = Identity & {
  path: string;
  text: string;
  updates: Map<number, string>;
};

// One source can be dirty at a time. Keep it above editor and route lifetimes,
// in this tab only. Never replay by path, even if a restore reuses the name.
export class Recovery {
  draft?: Draft;
  matches({ user, project, file }: Identity) {
    const d = this.draft;
    return !d || (d.user === user && d.project === project && d.file === file);
  }
  canLeave = () => {
    if (!this.draft) return true;
    notify("Unsaved edits. Wait for synchronization or recover your draft.");
    return false;
  };
}

export function protectNavigation(recovery: Recovery, navigate: () => void) {
  let index = history.state?.krabIndex ?? 0;
  let current = location.href;
  function remember() {
    history.replaceState({ ...history.state, krabIndex: index }, "");
    current = location.href;
  }
  function pop(e: PopStateEvent) {
    const target = e.state?.krabIndex;
    if (target === index && location.href === current) return;
    if (!recovery.canLeave()) {
      // Undo a known traversal without deleting forward history. For entries
      // outside our router, restore the URL without starting another load.
      if (Number.isSafeInteger(target) && target !== index)
        history.go(index - target);
      else
        history.replaceState(
          { ...history.state, krabIndex: index },
          "",
          current,
        );
      return;
    }
    index = target ?? 0;
    remember();
    navigate();
  }
  function warn(e: BeforeUnloadEvent) {
    if (!recovery.draft) return;
    e.preventDefault();
    e.returnValue = true;
  }
  remember();
  window.addEventListener("popstate", pop);
  window.addEventListener("beforeunload", warn);
  return {
    open(url: string) {
      if (!recovery.canLeave()) return false;
      history.pushState({ krabIndex: ++index }, "", url);
      current = location.href;
      return true;
    },
    replace(url: string) {
      history.replaceState({ ...history.state, krabIndex: index }, "", url);
      current = location.href;
    },
    dispose() {
      window.removeEventListener("popstate", pop);
      window.removeEventListener("beforeunload", warn);
    },
  };
}
