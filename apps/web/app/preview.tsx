import katex from "katex";
import { useState } from "react";
import { Minus, Plus, Download, ExternalLink, FileText } from "lucide-react";
import { tip } from "./ui";
import type { Build } from "../../../packages/core/src/model";
function parts(s: string) {
  return s.split(/(\$[^$]+\$)/).map((t, i) =>
    t.startsWith("$") ? (
      <span
        key={i}
        dangerouslySetInnerHTML={{
          __html: katex.renderToString(t.slice(1, -1), {
            throwOnError: false,
            trust: false,
            maxExpand: 200,
            maxSize: 8,
          }),
        }}
      />
    ) : (
      t.replace(/\\(?:textbf|textit|emph|cite)\{([^}]+)\}/g, "$1")
    ),
  );
}
function Paper({ text }: { text: string }) {
  const body = (text.split("\\begin{document}")[1] ?? text)
    .split("\\end{document}")[0]
    .slice(0, 26000);
  return (
    <article className="paper">
      {body.includes("\\maketitle") && (
        <>
          <h1>{text.match(/\\title\{([^}]+)\}/)?.[1]}</h1>
          <center>{text.match(/\\author\{([^}]+)\}/)?.[1]}</center>
        </>
      )}
      {body
        .replace(/%[^\n]*/g, "")
        .replace(
          /\\(maketitle|bibliographystyle\{.*?\}|bibliography\{.*?\})/g,
          "",
        )
        .split(
          /(\\(?:sub)?section\*?\{[^}]*\}|\\begin\{abstract\}[^]*?\\end\{abstract\}|\\begin\{equation\*?\}[^]*?\\end\{equation\*?\}|\\\[[^]*?\\\]|\n\s*\n)/,
        )
        .map((raw, i) => {
          const s = raw.trim();
          if (!s) return null;
          if (/^\\(sub)?section/.test(s))
            return <h2 key={i}>{s.slice(s.indexOf("{") + 1, -1)}</h2>;
          if (s.startsWith("\\begin{abstract}"))
            return (
              <div className="abstract" key={i}>
                <center>
                  <strong>Abstract</strong>
                </center>
                <p>{parts(s.slice(16, -14))}</p>
              </div>
            );
          if (s.startsWith("\\begin{equation") || s.startsWith("\\["))
            return (
              <div
                key={i}
                dangerouslySetInnerHTML={{
                  __html: katex.renderToString(
                    s.replace(/\\(begin|end)\{equation\*?\}|\\[\[\]]/g, ""),
                    {
                      displayMode: true,
                      throwOnError: false,
                      trust: false,
                      maxExpand: 200,
                      maxSize: 8,
                    },
                  ),
                }}
              />
            );
          return <p key={i}>{parts(s)}</p>;
        })}
    </article>
  );
}
export default function Preview({
  source,
  build,
  history,
}: {
  source: string;
  build?: Build;
  history: boolean;
}) {
  const [zoom, set] = useState(100);
  const url = build
    ? "/api/download/" + build.project + "/pdf/" + build.id
    : "";
  return (
    <section className="preview">
      <div className="row bar">
        <FileText />
        {build
          ? history
            ? "Build r" + build.revision
            : "PDF preview"
          : "Source preview"}
        <span className="grow" />
        {build ? (
          <>
            <a {...tip("Open PDF")} target="_blank" rel="noreferrer" href={url}>
              <ExternalLink />
            </a>
            <a download="main.pdf" {...tip("Download PDF")} href={url}>
              <Download />
            </a>
          </>
        ) : (
          <>
            <button
              {...tip("Zoom out")}
              onClick={() => set(Math.max(60, zoom - 10))}
            >
              <Minus />
            </button>
            {zoom}%
            <button
              {...tip("Zoom in")}
              onClick={() => set(Math.min(180, zoom + 10))}
            >
              <Plus />
            </button>
          </>
        )}
      </div>
      {build ? (
        <iframe title="PDF preview" src={url} />
      ) : (
        <div className="preview-scroll">
          <small>Approximate layout · Compile for PDF</small>
          <div style={{ width: zoom + "%", containerType: "inline-size" }}>
            <Paper text={source} />
          </div>
        </div>
      )}
    </section>
  );
}
