// ─── StorePage.tsx ──────────────────────────────────────────────────────────
// Unstable Extensions Store: search the Chrome Web Store and install extensions
// by converting CRXs locally. Installation is client-side — nothing is
// republished.
//
// Styled to match the Alt+K command palette (cmdk): dark popover background,
// compact rows, accent selection, border-b search input.

import { useCallback, useMemo, useState } from "react";
import { buildExtensionBundle } from "@workspace/extension-core";
import {
  getExtensionMetas,
  removeExtension,
  saveExtension,
  type ExtensionMeta,
} from "../lib/extensions";

const API_BASE = "/api";

interface CwsSearchResult {
  storeId: string;
  name: string;
  description?: string;
  icon?: string;
}

function isStoreId(value: string): boolean {
  return /^[a-p]{32}$/.test(value);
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

export default function StorePage({
  onExtensionsChanged,
  extensions,
}: {
  onExtensionsChanged?: () => void;
  extensions: ExtensionMeta[];
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<CwsSearchResult[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<Record<string, boolean>>({});
  const [uninstalling, setUninstalling] = useState<Record<string, boolean>>({});
  const [downloadError, setDownloadError] = useState<{ storeId: string; message: string } | null>(null);
  const installedIds = useMemo(() => new Set(extensions.map((e) => e.id)), [extensions]);

  const refreshExtensions = useCallback(async () => {
    try {
      const metas = await getExtensionMetas();
      onExtensionsChanged?.();
      return metas;
    } catch { return extensions; }
  }, [extensions, onExtensionsChanged]);

  const handleSearch = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) {
      setSearchResults([]);
      setSearchError(null);
      return;
    }
    setSearchLoading(true);
    setSearchError(null);
    try {
      const res = await fetch(`${API_BASE}/extensions/search?q=${encodeURIComponent(trimmed)}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        setSearchError("Search unavailable.");
        setSearchResults([]);
        return;
      }
      const data = await res.json();
      setSearchResults(Array.isArray(data.results) ? data.results : []);
    } catch {
      setSearchError("Unable to reach the store.");
      setSearchResults([]);
    } finally {
      setSearchLoading(false);
    }
  }, []);

  const installByStoreId = useCallback(async (storeId: string) => {
    if (!isStoreId(storeId)) return;
    setInstalling((prev) => ({ ...prev, [storeId]: true }));
    setDownloadError(null);
    try {
      const res = await fetch(`${API_BASE}/extensions/download/${encodeURIComponent(storeId)}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Download failed (HTTP ${res.status}).`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) {
        throw new Error("Empty CRX payload from Chrome Web Store.");
      }
      const magic = new TextDecoder().decode(bytes.slice(0, 4));
      if (magic !== "Cr24") {
        throw new Error("Chrome Web Store did not return a CRX archive.");
      }

      const { bundle } = await buildExtensionBundle(bytes, {
        storeId,
        source: "store",
        sourceUrl: `https://chromewebstore.google.com/detail/${storeId}`,
      });

      await saveExtension(bundle);
      setInstalling((prev) => { const next = { ...prev }; delete next[storeId]; return next; });
      await refreshExtensions();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[store] install failed", storeId, err);
      setDownloadError({ storeId, message });
      setInstalling((prev) => { const next = { ...prev }; delete next[storeId]; return next; });
      alert(`Failed to install "${storeId}": ${message}`);
    }
  }, [refreshExtensions]);

  const uninstallById = useCallback(async (id: string) => {
    setUninstalling((prev) => ({ ...prev, [id]: true }));
    try {
      await removeExtension(id);
      await refreshExtensions();
    } finally {
      setUninstalling((prev) => { const next = { ...prev }; delete next[id]; return next; });
    }
  }, [refreshExtensions]);

  const downloadCrx = useCallback((storeId: string) => {
    if (!isStoreId(storeId)) return;
    window.location.href = `${API_BASE}/extensions/download/${encodeURIComponent(storeId)}`;
  }, []);

  const isInstalled = (id: string) => installedIds.has(id);

  /** Installed extensions rendered as rows when the search box is empty. */
  const installedExtensions = useMemo(
    () => extensions.slice().sort((a, b) => (b.installedAt ?? 0) - (a.installedAt ?? 0)),
    [extensions],
  );

  /** Renders a single extension row. `kind` is "installed" or "store". */
  function renderRow(item: ExtensionMeta | CwsSearchResult, kind: "installed" | "store") {
    const isStore = kind === "store";
    const rowId = isStore ? (item as CwsSearchResult).storeId : (item as ExtensionMeta).id;
    const installed = isStore ? isInstalled(rowId) : true;
    return (
      <div
        key={isStore ? (item as CwsSearchResult).storeId : (item as ExtensionMeta).id}
        style={{ display: "flex", alignItems: "center", gap: "0.65rem", padding: "0.55rem 0.7rem", borderRadius: "6px", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", cursor: "default" }}
      >
        <div style={{ width: 30, height: 30, borderRadius: 5, background: "var(--t-bg-tertiary)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, overflow: "hidden" }}>
          {(isStore ? (item as CwsSearchResult).icon : (item as ExtensionMeta).iconDataUrl) ? (
            <img
              src={(isStore ? (item as CwsSearchResult).icon : (item as ExtensionMeta).iconDataUrl)!}
              alt=""
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
              onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
            />
          ) : (
            <BlocksIcon size={13} style={{ color: "var(--t-text-muted)" }} />
          )}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: "0.4rem", fontSize: "0.72rem", fontWeight: 500, color: "var(--t-text)" }}>{item.name}</div>
          {isStore && (item as CwsSearchResult).description && (
            <p style={{ margin: "1px 0 0", fontSize: "0.6rem", color: "var(--t-text-muted)", lineHeight: 1.3 }}>{(item as CwsSearchResult).description}</p>
          )}
          {!isStore && (
            <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", fontSize: "0.6rem", color: "var(--t-text-muted)", marginTop: 2 }}>
              <span>{(item as ExtensionMeta).version}</span>
              <span style={{ color: compatColor((item as ExtensionMeta).compat.level) }}>{compatLabel((item as ExtensionMeta).compat.level)}</span>
            </div>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "0.3rem", flexShrink: 0 }}>
          {installed ? (
            <>
              <span style={{ fontSize: "0.58rem", color: "#4ade80", fontWeight: 600 }}>Installed</span>
              <button
                onClick={(e) => { e.stopPropagation(); void uninstallById(rowId); }}
                disabled={uninstalling[rowId]}
                style={{ background: "transparent", border: "1px solid rgba(248,113,113,0.35)", color: "#f87171", borderRadius: "4px", padding: "0.2rem 0.5rem", fontSize: "0.58rem", cursor: uninstalling[rowId] ? "default" : "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
              >
                {uninstalling[rowId] ? "Removing…" : "Uninstall"}
              </button>
            </>
          ) : isStore && installing[rowId] ? (
            <span style={{ fontSize: "0.58rem", color: "var(--t-accent)" }}>Installing…</span>
          ) : isStore ? (
            <>
              <button
                onClick={(e) => { e.stopPropagation(); void installByStoreId(rowId); }}
                style={{ background: "rgba(100,100,255,0.1)", border: "1px solid rgba(100,100,255,0.35)", color: "#7c83ff", borderRadius: "4px", padding: "0.2rem 0.5rem", fontSize: "0.58rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
              >
                Install
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); void downloadCrx(rowId); }}
                style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.2)", color: "rgba(255,255,255,0.6)", borderRadius: "4px", padding: "0.2rem 0.5rem", fontSize: "0.58rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
              >
                CRX
              </button>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--t-bg)", fontFamily: "'Space Grotesk', sans-serif" }}>
      <div style={{ padding: "1rem 1.5rem", borderBottom: "1px solid var(--t-border-light)", display: "flex", alignItems: "center", gap: "0.75rem", flexShrink: 0 }}>
        <Puzzle size={18} style={{ opacity: 0.8 }} />
        <h2 style={{ margin: 0, fontSize: "0.85rem", fontWeight: 600, color: "var(--t-text)", flex: 1, letterSpacing: "0.01em" }}>Extensions Store</h2>
        <button
          onClick={() => { /* handled by parent to close */ }}
          style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "rgba(255,255,255,0.7)", borderRadius: "6px", padding: "0.3rem 0.6rem", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
        >
          Back to browsing
        </button>
      </div>

      {downloadError && (
        <div style={{ padding: "0.75rem 1.5rem", background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.3)", color: "#f87171", fontSize: "0.68rem", fontFamily: "'Space Grotesk', sans-serif", marginBottom: "0.75rem" }}>
          <strong>Install failed for {downloadError.storeId}:</strong> {downloadError.message}
          <button
            onClick={() => setDownloadError(null)}
            style={{ marginLeft: "0.75rem", background: "transparent", border: "none", color: "#f87171", fontSize: "0.62rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif", textDecoration: "underline" }}
          >
            dismiss
          </button>
        </div>
      )}

      <div style={{ flex: 1, overflowY: "auto", padding: "0.75rem 1.5rem", display: "flex", flexDirection: "column", gap: "0.9rem" }}>
        {/* Search (command-palette style) */}
        <section>
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)", marginBottom: "0.5rem" }}>
            <SearchIcon size={13} />
            <span>Search Chrome Web Store</span>
          </div>
          <div style={{ position: "relative", display: "flex", flexDirection: "column", gap: "0.5rem" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", borderRadius: "6px", overflow: "hidden" }}>
              <SearchIcon size={13} style={{ opacity: 0.5, marginLeft: 0.55 }} />
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void handleSearch(searchQuery); }}
                placeholder="Search extensions…"
                style={{ flex: 1, background: "transparent", border: "none", color: "var(--t-text)", padding: "0.5rem 0.7rem", fontSize: "0.68rem", fontFamily: "'Space Grotesk', sans-serif", outline: "none" }}
              />
              {searchQuery && (
                <button
                  onClick={() => { setSearchQuery(""); setSearchResults([]); setSearchError(null); }}
                  style={{ background: "none", border: "none", color: "rgba(255,255,255,0.4)", cursor: "pointer", padding: "0 0.5rem", fontSize: "0.6rem" }}
                >
                  ×
                </button>
              )}
            </div>
            {searchLoading && (
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", paddingLeft: 2.2, fontSize: "0.62rem", color: "var(--t-text-muted)" }}>
                <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", border: "2px solid rgba(100,100,255,0.3)", borderTopColor: "#7c83ff" }}></span>
                Searching…
              </div>
            )}
          </div>
          {searchError && (
            <p style={{ margin: 0, fontSize: "0.62rem", color: "#f87171" }}>{searchError}</p>
          )}
        </section>

        {/* Results */}
        <section>
          {!searchQuery.trim() ? (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: "0.5rem", marginBottom: "0.5rem" }}>
                <span style={{ fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)" }}>
                  Installed extensions ({installedExtensions.length})
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
                {installedExtensions.length === 0 ? (
                  <p style={{ margin: 0, fontSize: "0.68rem", color: "var(--t-text-muted)" }}>No extensions installed. Search the Chrome Web Store above to install one.</p>
                ) : (
                  installedExtensions.map((e) => renderRow(e, "installed"))
                )}
              </div>
            </>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: "0.5rem", marginBottom: "0.5rem" }}>
                <span style={{ fontSize: "0.65rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--t-text-muted)" }}>
                  {searchResults.length} result{searchResults.length !== 1 ? "s" : ""}
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
                {searchResults.length === 0 && !searchLoading ? (
                  <p style={{ margin: 0, fontSize: "0.68rem", color: "var(--t-text-muted)" }}>No extensions found.</p>
                ) : (
                  searchResults.map((r) => renderRow(r, "store"))
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Puzzle({ size = 16, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <path d="M12 2c3.39 0 6.3 2.23 7.16 5.12L21 12l-1.84 4.88c-0.86 2.89-3.77 5.12-7.16 5.12S3.39 14.23 2.5 11.34L3 12l1.84-4.88C3.39 4.23 6.3 2 12 2Z" />
      <path d="M19 12H5M7 19l-2 2 2 2M17 5l2-2-2-2" />
    </svg>
  );
}

function SearchIcon({ size = 13, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

function BlocksIcon({ size = 13, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <rect x="3" y="3" width="7" height="7" />
      <rect x="14" y="3" width="7" height="7" />
      <rect x="14" y="14" width="7" height="7" />
      <rect x="3" y="14" width="7" height="7" />
    </svg>
  );
}
