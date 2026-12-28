import "@fontsource-variable/inter";
import "katex/dist/katex.min.css";
import "./style.css";
export const metadata = {
  title: "KRAB · Research workspace",
  description: "Collaborative LaTeX workspace",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{document.documentElement.dataset.theme=localStorage.getItem('theme')||'system'}catch{}",
          }}
        />
        {children}
      </body>
    </html>
  );
}
