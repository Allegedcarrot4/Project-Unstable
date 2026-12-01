import { useState } from "react";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "framer-motion";

/**
 * Consent gate for embedded use.
 *
 * The frontend allows one external origin to frame Unstable (see
 * `frame-ancestors` in deploy/frontend/nginx.conf.template). Framing alone is
 * how clickjacking works: an invisible copy of the app can be stacked under a
 * decoy so a visitor "clicks" enter, navigates away or starts a download
 * without meaning to.
 *
 * So a framed copy boots nothing until the visitor activates it here. No
 * service worker, no tabs, no proxy transport, no AI request and no password
 * prompt runs while this screen is showing, which means a silent frame can
 * never act on someone's behalf. Top-level use is untouched: `window.top ===
 * window` renders the app exactly as before, with no extra UI.
 */
const EMBED_OK_KEY = "unstable_embed_ok";

function isFramed(): boolean {
  try {
    return window.top !== window;
  } catch {
    // A cross-origin parent can throw on some old engines; that means framed.
    return true;
  }
}

function embedderOrigin(): string | null {
  // `ancestorOrigins` cannot be spoofed by the embedding page and is the more
  // reliable source. `document.referrer` is the fallback for browsers that do
  // not implement it (Firefox).
  try {
    const origin = location.ancestorOrigins?.[0];
    if (origin) return origin;
  } catch { /* not implemented */ }
  try {
    return document.referrer ? new URL(document.referrer).origin : null;
  } catch {
    return null;
  }
}

function readEnabled(): boolean {
  try {
    return sessionStorage.getItem(EMBED_OK_KEY) === "1";
  } catch {
    return false;
  }
}

export default function EmbedGate({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(() => !isFramed() || readEnabled());
  const reduceMotion = useReducedMotion();

  if (enabled) return <>{children}</>;

  const host = embedderOrigin() ?? "an external site";

  function enable() {
    // sessionStorage is partitioned per top-level site, so this naturally
    // applies to this embedder only, for this tab, and never carries over.
    try {
      sessionStorage.setItem(EMBED_OK_KEY, "1");
    } catch { /* storage blocked: enabling still works for this view */ }
    setEnabled(true);
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#0d0d0d",
        fontFamily: "'Space Grotesk', sans-serif",
        padding: "1.5rem",
        boxSizing: "border-box",
      }}
    >
      <motion.div
        initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
        style={{
          width: "100%",
          maxWidth: 420,
          border: "1px solid rgba(255,255,255,0.12)",
          background: "#111111",
          padding: "1.75rem 1.5rem",
          display: "flex",
          flexDirection: "column",
          gap: "0.9rem",
        }}
      >
        <p
          style={{
            margin: 0,
            fontSize: "0.62rem",
            letterSpacing: "0.3em",
            textTransform: "uppercase",
            color: "rgba(255,255,255,0.35)",
          }}
        >
          unstable
        </p>

        <p style={{ margin: 0, fontSize: "0.92rem", color: "#e8e8e8", lineHeight: 1.4 }}>
          This page is embedding Unstable.
        </p>

        <p
          style={{
            margin: 0,
            fontSize: "0.72rem",
            color: "rgba(255,255,255,0.55)",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            wordBreak: "break-all",
          }}
        >
          {host}
        </p>

        <p style={{ margin: 0, fontSize: "0.72rem", color: "rgba(255,255,255,0.4)", lineHeight: 1.6 }}>
          Nothing loads inside a frame until you enable it here, so a hidden frame cannot
          navigate or make requests for you. Only enable this if you trust the page above.
        </p>

        <button
          type="button"
          onClick={enable}
          style={{
            marginTop: "0.25rem",
            border: "none",
            borderRadius: 0,
            background: "#e8e8e8",
            color: "#0d0d0d",
            padding: "0.75rem 1rem",
            fontFamily: "'Space Grotesk', sans-serif",
            fontSize: "0.66rem",
            fontWeight: 600,
            letterSpacing: "0.2em",
            textTransform: "uppercase",
            cursor: "pointer",
            transition: "background 0.15s",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "#bbbbbb"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "#e8e8e8"; }}
        >
          enable
        </button>
      </motion.div>
    </div>
  );
}
