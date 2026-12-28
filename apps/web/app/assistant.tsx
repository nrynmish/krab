import { useState, useRef, useEffect, type RefObject } from "react";
import diff from "fast-diff";
import { ArrowUp, Check, Sparkles, X } from "lucide-react";
import type { Source } from "./editor";
import { notify } from "./ui";
type Request = { text: string; from: number; to: number };
export default function Assistant({
  editor,
  project,
  file,
  revision,
  models,
  ready,
  canEdit,
  close,
}: {
  editor: RefObject<Source | null>;
  project: string;
  file: string;
  revision: number;
  models: string[];
  ready: boolean;
  canEdit: boolean;
  close: () => void;
}) {
  const [turns, remember] = useState<{ prompt: string; answer: string }[]>([]);
  const [answer, set] = useState(""),
    [ask, prompt] = useState(""),
    [model, pick] = useState(models[0]),
    [edit, mode] = useState(false),
    [busy, wait] = useState(false),
    [base, propose] = useState<Request>(),
    [logs, attach] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  async function generate() {
    const input = editor.current?.read();
    if (!ready || !input || !ask.trim()) return;
    wait(true);
    set("");
    propose(undefined);
    abort.current = new AbortController();
    try {
      const res = await fetch("/api/assist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project,
          file,
          revision,
          model,
          edit,
          logs,
          prompt: ask,
          turns: turns.slice(-4).map((t) => ({
            prompt: t.prompt.slice(0, 1000),
            answer: t.answer.slice(0, 2500),
          })),
          from: input.from,
          to: input.to,
        }),
        signal: abort.current.signal,
      });
      if (!res.ok) throw Error((await res.json()).error);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "",
        output = "",
        complete = false;
      while (!complete) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += value;
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const part = line.slice(5).trim();
          if (part === "[DONE]") {
            complete = true;
            break;
          }
          const event = JSON.parse(part);
          if (event.error) throw Error("Model error");
          const choice = event.choices?.[0];
          if (choice?.finish_reason && choice.finish_reason !== "stop")
            throw Error("The model stopped before completing the response.");
          output += choice?.delta?.content || "";
          set(output);
        }
      }
      if (!complete || !output.trim()) throw Error("Incomplete response");
      if (!edit) {
        remember((prev) =>
          [...prev, { prompt: ask, answer: output }].slice(-4),
        );
        set("");
        prompt("");
      }
      if (edit)
        propose(
          input.from === input.to
            ? { ...input, from: 0, to: input.text.length }
            : input,
        );
    } catch (e) {
      notify(e);
    } finally {
      wait(false);
    }
  }
  function apply() {
    if (!base || !ready || editor.current?.read().text !== base.text)
      return notify("Source changed. Request a fresh proposal.");
    editor.current.replace(base.from, base.to, answer);
    propose(undefined);
    set("");
    prompt("");
  }
  return (
    <aside className="assistant">
      <div className="row between bar">
        <Sparkles /> Assistant <span className="grow" />
        <button className="close" aria-label="Close assistant" onClick={close}>
          <X />
        </button>
      </div>
      <section>
        {!models.length ? (
          <p>
            Set OPENROUTER_KEY and MODELS on the server to enable writing
            assistance.
          </p>
        ) : (
          <>
            <select value={model} onChange={(e) => pick(e.target.value)}>
              {models.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
            <div className="response">
              {turns.map((t, i) => (
                <div key={i} className="turn">
                  <b>{t.prompt}</b>
                  <p>{t.answer}</p>
                </div>
              ))}
              {base
                ? diff(base.text.slice(base.from, base.to), answer).map(
                    ([type, t], i) =>
                      type === 0 ? (
                        t
                      ) : type < 0 ? (
                        <del key={i}>{t}</del>
                      ) : (
                        <ins key={i}>{t}</ins>
                      ),
                  )
                : answer ||
                  (!turns.length &&
                    "Ask about an equation, summarize this file, or select text to revise.")}
            </div>
            {base && (
              <div className="row">
                <button
                  className="primary"
                  disabled={!canEdit || !ready}
                  onClick={apply}
                >
                  <Check />
                  Accept
                </button>
                <button
                  onClick={() => {
                    propose(undefined);
                    set("");
                  }}
                >
                  Reject
                </button>
              </div>
            )}
            {!!turns.length && (
              <button disabled={busy} onClick={() => remember([])}>
                Clear chat
              </button>
            )}
            <label>
              <input
                type="checkbox"
                checked={logs}
                onChange={(e) => attach(e.target.checked)}
              />{" "}
              Include latest build log
            </label>
            {canEdit && (
              <label>
                <input
                  type="checkbox"
                  checked={edit}
                  onChange={(e) => mode(e.target.checked)}
                />{" "}
                Propose an edit
              </label>
            )}
            <textarea
              rows={4}
              placeholder="Ask about this file…"
              value={ask}
              onChange={(e) => prompt(e.target.value)}
            />
            <small>
              Sends recent chat, file context and selection to OpenRouter.{" "}
              {edit &&
                "With no text selected, the proposal covers the whole file."}
            </small>
            {busy ? (
              <button onClick={() => abort.current?.abort()}>Stop</button>
            ) : (
              <button
                className="primary"
                disabled={!ready || !ask.trim()}
                onClick={generate}
              >
                <ArrowUp />
                Send
              </button>
            )}
          </>
        )}
      </section>
    </aside>
  );
}
