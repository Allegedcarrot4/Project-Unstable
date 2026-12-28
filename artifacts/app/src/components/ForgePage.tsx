// ─── ForgePage.tsx ──────────────────────────────────────────────────────────
// Unstable Forge UI: describe an extension in plain language, generate it with
// AI (admin-gated, never auto-published), review the output, and install it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "../supabase";
import { bundleFromForgeFiles } from "../lib/forge";
import {
  getExtensionMetas,
  saveExtension,
  type ExtensionMeta,
} from "../lib/extensions";

const API_BASE = "/api";

interface ForgeFile {
  path: string;
  content: string;
}

interface ForgeResult {
  name: string;
  version: string;
  description: string;
  manifest: Record<string, unknown>;
  files: Record<string, string>;
}

const TEMPLATES: Array<{ id: string; label: string; prompt: string }> = [
  {
    id: "dark-mode",
    label: "Dark mode forcer",
    prompt: "A content script that forces a dark theme on every page by injecting a CSS rule that inverts colors and sets a dark background, with a toggle button in the action popup to enable/disable it.",
  },
  {
    id: "site-blocker",
    label: "Site blocker",
    prompt: "An extension using declarativeNetRequest to block requests to a user-configurable list of domains, with the action popup letting the user add and remove domains from the block list, using chrome.storage.local to persist the list.",
  },
  {
    id: "title-modifier",
    label: "Page title modifier",
    prompt: "A content script that runs on all pages and appends \" - via Unstable\" to the document title, with chrome.storage.local to customize the suffix.",
  },
  {
    id: "cookie-hider",
    label: "Cookie banner hider",
    prompt: "A content script that hides common cookie-consent banners by removing elements matching typical cookie-dialog selectors, running at document_start on all URLs.",
  },
];

export default function ForgePage({
  user,
  profile,
  session,
  onAuthenticated,
  onExtensionsChanged,
  extensions,
}: {
  user?: { id?: string | null; email?: string | null } | null;
  profile?: { username?: string | null } | null;
  session?: { access_token?: string | null } | null;
  onAuthenticated?: (payload?: any) => void;
  onExtensionsChanged?: () => void;
  extensions: ExtensionMeta[];
}) {
  const [prompt, setPrompt] = useState("");
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState<ForgeResult | null>(null);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<string | null>(null);
  const installedIds = useMemo(() => new Set(extensions.map((e) => e.id)), [extensions]);

  const isInstalled = (id: string) => installedIds.has(id);

  const applyTemplate = useCallback((id: string) => {
    const t = TEMPLATES.find((t) => t.id === id);
    if (t) {
      setSelectedTemplate(id);
      setPrompt(t.prompt);
      setError(null);
      setGenerated(null);
    }
  }, []);

  const handleGenerate = useCallback(async () => {
    const p = prompt.trim();
    if (!p) { setError("Enter a prompt or choose a template."); return; }
    setGenerating(true);
    setError(null);
    setGenerated(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const token = session?.access_token;
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${API_BASE}/forge/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: p }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Generation failed (${res.status}).`);
      }
      setGenerated(data as ForgeResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Generation failed.");
    } finally {
      setGenerating(false);
    }
  }, [prompt, session?.access_token]);

  const handleInstall = useCallback(async () => {
    if (!generated) return;
    setInstalling(true);
    try {
      const bundle = bundleFromForgeFiles(generated.files, { source: "forge" });
      await saveExtension(bundle);
      setInstalling(false);
      setGenerated(null);
      setError(null);
      await onExtensionsChanged?.();
    } catch (err) {
      setInstalling(false);
      setError(err instanceof Error ? err.message : "Install failed.");
    }
  }, [generated, onExtensionsChanged]);

  const handleRefresh = useCallback(async () => {
    await onExtensionsChanged?.();
  }, [onExtensionsChanged]);

  // Sign-in gate: Forge requires a session (server enforces admin).
  if (!session?.access_token) {
    return (
      <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--t-bg)", fontFamily: "'Space Grotesk', sans-serif", padding: "1.5rem" }}>
        <h2 style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--t-text)", letterSpacing: "0.01em" }}>Forge</h2>
        <p style={{ marginTop: "0.5rem", fontSize: "0.68rem", color: "var(--t-text-muted)" }}>
          Sign in to use Unstable Forge (admin-only AI extension generation).
        </p>
        <button
          onClick={() => onAuthenticated?.()}
          style={{ marginTop: "1rem", background: "var(--t-accent)", border: "none", color: "#0d0d0d", borderRadius: "6px", padding: "0.45rem 1rem", fontSize: "0.68rem", fontWeight: 600, cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
        >
          Sign in
        </button>
      </div>
    );
  }

  const filePaths = useMemo(() => Object.keys(generated?.files || {}), [generated]);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--t-bg)", fontFamily: "'Space Grotesk', sans-serif" }}>
      <div style={{ padding: "1rem 1.5rem", borderBottom: "1px solid var(--t-border-light)", display: "flex", alignItems: "center", gap: "0.75rem", flexShrink: 0 }}>
        <Atom size={18} style={{ opacity: 0.8 }} />
        <h2 style={{ margin: 0, fontSize: "0.85rem", fontWeight: 600, color: "var(--t-text)", flex: 1, letterSpacing: "0.01em" }}>Forge</h2>
        <span style={{ fontSize: "0.58rem", letterSpacing: "0.08em", textTransform: "uppercase", color: "rgba(255,255,255,0.4)", padding: "0.1rem 0.45rem", border: "1px solid rgba(255,255,255,0.15)", borderRadius: "3px" }}>
          Admin only
        </span>
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: "0.75rem 1.5rem", display: "flex", flexDirection: "column", gap: "0.9rem" }}>
        {/* Prompt */}
        <section>
          <label style={{ display: "flex", alignItems: "center", gap: "0.4rem", fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)", marginBottom: "0.4rem" }}>
            <Zap size={12} />
            <span>What should the extension do?</span>
          </label>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="e.g. Block all ads on example.com"
            rows={4}
            style={{ width: "100%", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", color: "var(--t-text)", borderRadius: "6px", padding: "0.5rem 0.7rem", fontSize: "0.68rem", fontFamily: "'Space Grotesk', sans-serif", resize: "vertical" }}
          />
          {error && <p style={{ margin: "0.35rem 0 0", fontSize: "0.62rem", color: "#f87171" }}>{error}</p>}
        </section>

        {/* Templates */}
        <section>
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)", marginBottom: "0.4rem" }}>
            <Layers size={12} />
            <span>Templates</span>
          </div>
          <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                onClick={() => applyTemplate(t.id)}
                style={{ background: selectedTemplate === t.id ? "rgba(100,100,255,0.15)" : "var(--t-bg-secondary)", border: `1px solid ${selectedTemplate === t.id ? "rgba(100,100,255,0.45)" : "var(--t-border-light)"}`, color: "var(--t-text)", borderRadius: "6px", padding: "0.4rem 0.65rem", fontSize: "0.62rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif", whiteSpace: "nowrap" }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </section>

        {/* Generate */}
        <div style={{ display: "flex", justifyContent: "flex-start" }}>
          <button
            onClick={handleGenerate}
            disabled={generating || !prompt.trim()}
            style={{ background: "var(--t-accent)", border: "none", color: "#0d0d0d", borderRadius: "6px", padding: "0.5rem 1.2rem", fontSize: "0.68rem", fontWeight: 600, cursor: generating ? "default" : "pointer", fontFamily: "'Space Grotesk', sans-serif", opacity: generating ? 0.6 : 1 }}
          >
            {generating ? "Generating…" : "Generate extension"}
          </button>
        </div>

        {/* Result */}
        {generated && (
          <section>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" }}>
              <CheckCircle size={14} style={{ color: "#4ade80" }} />
              <span style={{ fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)" }}>Generated extension</span>
            </div>
            <div style={{ display: "flex", gap: "0.6rem" }}>
              <div style={{ flex: 1, minWidth: 0, background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", borderRadius: "6px", overflow: "hidden", display: "flex", flexDirection: "column" }}>
                <div style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--t-border-light)", fontSize: "0.62rem", fontWeight: 600, color: "var(--t-text)" }}>{generated.name}</div>
                <div style={{ padding: "0.5rem 0.7rem", fontSize: "0.6rem", color: "var(--t-text-muted)", overflow: "hidden", textOverflow: "ellipsis", maxHeight: 3.2 * 16 }}>{generated.description}</div>
                <div style={{ flex: 1, overflow: "auto", fontSize: "0.58rem", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", padding: "0.5rem" }}>
                  {JSON.stringify(generated.manifest, null, 2)}
                </div>
              </div>
              <div style={{ flex: 0.6, minWidth: 0, background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", borderRadius: "6px", overflow: "hidden", display: "flex", flexDirection: "column" }}>
                <div style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--t-border-light)", fontSize: "0.62rem", fontWeight: 600, color: "var(--t-text)" }}>Files ({filePaths.length})</div>
                <div style={{ flex: 1, overflow: "auto" }}>
                  {filePaths.map((path) => (
                    <button
                      key={path}
                      onClick={() => setPreviewFile(previewFile === path ? null : path)}
                      style={{ width: "100%", textAlign: "left", background: "transparent", border: "none", borderBottom: "1px solid var(--t-border-light)", color: previewFile === path ? "#7c83ff" : "var(--t-text-muted)", padding: "0.35rem 0.7rem", fontSize: "0.6rem", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", cursor: "pointer" }}
                    >
                      {path}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div style={{ marginTop: "0.6rem", display: "flex", gap: "0.4rem" }}>
              {previewFile && (
                <div style={{ flex: 1, minWidth: 0, background: "#0d0d0d", border: "1px solid var(--t-border-light)", borderRadius: "6px", overflow: "auto", maxHeight: 240, padding: "0.5rem", fontSize: "0.58rem", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", color: "#e5e5e5" }}>
                  {generated.files[previewFile]}
                  <button onClick={() => setPreviewFile(null)} style={{ marginTop: "0.4rem", float: "right", background: "transparent", border: "none", color: "rgba(255,255,255,0.5)", fontSize: "0.55rem", cursor: "pointer" }}>Close</button>
                </div>
              )}
              <button
                onClick={handleInstall}
                disabled={installing || isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-"))}
                style={{ background: isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-")) ? "var(--t-bg-tertiary)" : "rgba(100,100,255,0.1)", border: `1px solid ${isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-")) ? "transparent" : "rgba(100,100,255,0.35)"}`, color: isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-")) ? "var(--t-text-muted)" : "#7c83ff", borderRadius: "6px", padding: "0.45rem 1rem", fontSize: "0.68rem", cursor: installing || isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-")) ? "default" : "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
              >
                {installing ? "Installing…" : isInstalled(generated.name.toLowerCase().replace(/[^a-z0-9]/g, "-")) ? "Installed" : "Install to Unstable"}
              </button>
            </div>
            <p style={{ margin: "0.4rem 0 0", fontSize: "0.6rem", color: "var(--t-text-muted)" }}>Forge never auto-publishes. Review the generated files before installing.</p>
          </section>
        )}

        {/* Installed extensions (from Forge) */}
        <section>
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)", marginBottom: "0.4rem" }}>
            <Download size={12} />
            <span>Installed extensions</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
            {extensions.filter((e) => e.source === "forge").map((e) => (
              <div key={e.id} style={{ display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.45rem 0.6rem", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", borderRadius: "6px" }}>
                <div style={{ width: 26, height: 26, borderRadius: 5, background: "var(--t-bg-tertiary)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                  <Blocks size={12} style={{ color: "var(--t-text-muted)" }} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: "0.68rem", fontWeight: 500, color: "var(--t-text)" }}>{e.name}</div>
                  <div style={{ fontSize: "0.58rem", color: "var(--t-text-muted)" }}>{e.version} &#8226; {e.compat.level}</div>
                </div>
                <span style={{ fontSize: "0.58rem", color: compatColor(e.compat.level) }}>{compatLabel(e.compat.level)}</span>
              </div>
            ))}
            {extensions.filter((e) => e.source === "forge").length === 0 && (
              <p style={{ margin: 0, fontSize: "0.62rem", color: "var(--t-text-muted)" }}>No Forge extensions installed yet.</p>
            )}
          </div>
          <button onClick={handleRefresh} style={{ marginTop: "0.3rem", background: "transparent", border: "none", color: "rgba(255,255,255,0.5)", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}>Refresh</button>
        </section>
      </div>
    </div>
  );
}

function compatLabel(level: ExtensionMeta["compat"]["level"]): string {
  switch (level) {
    case "full": return "Works";
    case "partial": return "Partial";
    case "unsupported": return "Won't work";
    default: return "Unknown";
  }
}

function compatColor(level: ExtensionMeta["compat"]["level"]): string {
  switch (level) {
    case "full": return "#4ade80";
    case "partial": return "#fbbf24";
    case "unsupported": return "#f87171";
    default: return "#94a3b8";
  }
}

function Atom({ size = 16, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2v20M2 12h20M16.24 7.76l5.66 5.66M7.76 16.24l5.66 5.66" />
    </svg>
  );
}

function Zap({ size = 12, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  );
}

function Layers({ size = 12, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 17 12 22 22 17" />
      <polyline points="2 12.5 12 17.5 22 12.5" />
    </svg>
  );
}

function CheckCircle({ size = 14, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="10 15 12 17 16 12" />
    </svg>
  );
}

function Download({ size = 12, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function Blocks({ size = 14, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <rect x="3" y="3" width="7" height="7" />
      <rect x="14" y="3" width="7" height="7" />
      <rect x="14" y="14" width="7" height="7" />
      <rect x="3" y="14" width="7" height="7" />
    </svg>
  );
}
