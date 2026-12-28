// ─── StorePage.tsx ──────────────────────────────────────────────────────────
// Unstable Extensions Store: browse the curated Top 10 catalog and search the
// Chrome Web Store, then install extensions by converting CRXs locally.
//
// Installation is client-side: the store downloads the CRX from the API proxy,
// converts it with buildExtensionBundle, and saves it to IndexedDB. Nothing is
// republished.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildExtensionBundle } from "@workspace/extension-core";
import {
  getExtensionMetas,
  metaFromBundle,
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

interface CwsDetail {
  storeId: string;
  name: string;
  description?: string;
  icon?: string;
}

interface CatalogExtension {
  storeId: string;
  name: string;
  description: string;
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
  const [catalog, setCatalog] = useState<CatalogExtension[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<CwsSearchResult[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<Record<string, boolean>>({});
  const [detailCache, setDetailCache] = useState<Record<string, CwsDetail>>({});
  const [downloadError, setDownloadError] = useState<{ storeId: string; message: string } | null>(null);
  const [compatOpen, setCompatOpen] = useState<{ meta: ExtensionMeta } | null>(null);
  const installedIds = useMemo(() => new Set(extensions.map((e) => e.id)), [extensions]);
  // Icon URLs that failed to load; falls back to the placeholder icon.
  const [failedIcons, setFailedIcons] = useState<Set<string>>(new Set());

  const fetchDetail = useCallback(async (storeId: string): Promise<CwsDetail | null> => {
    if (detailCache[storeId]) return detailCache[storeId];
    try {
      const res = await fetch(`${API_BASE}/extensions/detail/${encodeURIComponent(storeId)}`, {
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = await res.json();
      setDetailCache((prev) => ({ ...prev, [storeId]: data }));
      return data;
    } catch { return null; }
  }, []);


  const refreshExtensions = useCallback(async () => {
    try {
      const metas = await getExtensionMetas();
      onExtensionsChanged?.();
      return metas;
    } catch { return extensions; }
  }, [extensions, onExtensionsChanged]);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/extensions/catalog`, { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          setCatalog(Array.isArray(data.catalog) ? data.catalog : []);
        }
      } catch { /* catalog optional */ }
      finally { setCatalogLoaded(true); }
    })();
  }, []);

  // Pre-fetch CWS detail for every catalog item so their icons + descriptions
  // are available immediately in the store listing.
  useEffect(() => {
    if (!catalogLoaded || catalog.length === 0) return;
    (async () => {
      for (const c of catalog) {
        await fetchDetail(c.storeId);
      }
    })();
  }, [catalogLoaded, catalog, fetchDetail]);

  const handleSearch = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed || !trimmed.includes(".") && trimmed.length < 2) {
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
      // 1. Download the CRX from the API proxy.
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

      // 2. Convert locally to an Unstable bundle (never republish).
      const { bundle } = await buildExtensionBundle(bytes, {
        storeId,
        source: "store",
        sourceUrl: `https://chromewebstore.google.com/detail/${storeId}`,
      });

      // 3. Save to IndexedDB and refresh.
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

  // Direct CRX download fallback (bypasses conversion, saves the .crx file).
  const downloadCrx = useCallback((storeId: string) => {
    if (!isStoreId(storeId)) return;
    window.location.href = `${API_BASE}/extensions/download/${encodeURIComponent(storeId)}`;
  }, []);

  const isInstalled = (id: string) => installedIds.has(id);

  const catalogWithDetail = useMemo(() => {
    return catalog.map((c) => ({ ...c, detail: detailCache[c.storeId] }));
  }, [catalog, detailCache]);

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "var(--t-bg)", fontFamily: "'Space Grotesk', sans-serif" }}>
      <div style={{ padding: "1rem 1.5rem", borderBottom: "1px solid var(--t-border-light)", display: "flex", alignItems: "center", gap: "0.75rem", flexShrink: 0 }}>
        <ExtensionsIcon size={18} style={{ opacity: 0.8 }} />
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

      <div style={{ flex: 1, overflowY: "auto", padding: "0.75rem 1.5rem", display: "flex", flexDirection: "column", gap: "1rem" }}>
        {/* Top 10 catalog */}
        <section>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.75rem" }}>
            <Flame size={14} style={{ opacity: 0.8 }} />
            <span style={{ fontSize: "0.65rem", letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--t-text-muted)" }}>Curated Top 10</span>
          </div>
          {catalogLoaded ? catalog.length === 0 ? (
            <p style={{ margin: 0, fontSize: "0.68rem", color: "var(--t-text-muted)" }}>Catalog unavailable.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "0.55rem" }}>
              {catalogWithDetail.map((c) => (
                <div key={c.storeId} style={{ display: "flex", alignItems: "center", gap: "0.65rem", padding: "0.6rem 0.7rem", borderRadius: "8px", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)" }}>
                  <div style={{ width: 32, height: 32, borderRadius: 6, background: "var(--t-bg-tertiary)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, overflow: "hidden" }}>
                    {c.detail?.icon && !failedIcons.has(c.detail.icon) ? (
                      <img
                        src={c.detail.icon}
                        alt=""
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                        onError={(e) => {
                          setFailedIcons((prev) => { const next = new Set(prev); next.add(c.detail!.icon!); return next; });
                          (e.target as HTMLImageElement).style.display = "none";
                        }}
                      />
                    ) : (
                      <Blocks size={14} style={{ color: "var(--t-text-muted)" }} />
                    )}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "baseline", gap: "0.4rem", fontSize: "0.75rem", fontWeight: 500, color: "var(--t-text)" }}>{c.name}</div>
                    <p style={{ margin: "2px 0 0", fontSize: "0.62rem", color: "var(--t-text-muted)", lineHeight: 1.3 }}>{c.detail?.description || c.description}</p>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.3rem" }}>
                    {isInstalled(c.storeId) ? (
                      <span style={{ fontSize: "0.58rem", color: "#4ade80", fontWeight: 600 }}>Installed</span>
                    ) : installing[c.storeId] ? (
                      <span style={{ fontSize: "0.58rem", color: "var(--t-accent)" }}>Installing…</span>
                    ) : (
                      <>
                        <button
                          onClick={() => void installByStoreId(c.storeId)}
                          style={{ background: "rgba(100,100,255,0.1)", border: "1px solid rgba(100,100,255,0.35)", color: "#7c83ff", borderRadius: "4px", padding: "0.22rem 0.55rem", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
                        >
                          Add to Unstable
                        </button>
                        <button
                          onClick={() => void downloadCrx(c.storeId)}
                          style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.2)", color: "rgba(255,255,255,0.6)", borderRadius: "4px", padding: "0.22rem 0.55rem", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
                        >
                          CRX
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p style={{ margin: 0, fontSize: "0.68rem", color: "var(--t-text-muted)" }}>Loading catalog…</p>
          )}
        </section>

        {/* Chrome Web Store search */}
        <section style={{ borderTop: "1px solid var(--t-border-light)", paddingTop: "0.75rem" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.75rem" }}>
            <Search size={14} style={{ opacity: 0.8 }} />
            <span style={{ fontSize: "0.65rem", letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--t-text-muted)" }}>Search Chrome Web Store</span>
          </div>
          <div style={{ display: "flex", gap: "0.4rem", marginBottom: "0.75rem" }}>
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void handleSearch(searchQuery); }}
              placeholder="Search the Chrome Web Store (e.g. Dark Reader)"
              style={{ flex: 1, background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)", color: "var(--t-text)", borderRadius: "6px", padding: "0.45rem 0.7rem", fontSize: "0.68rem", fontFamily: "'Space Grotesk', sans-serif" }}
            />
            <button
              onClick={() => void handleSearch(searchQuery)}
              disabled={searchLoading}
              style={{ background: "var(--t-accent)", border: "none", color: "#0d0d0d", borderRadius: "6px", padding: "0 0.85rem", fontSize: "0.68rem", fontWeight: 600, cursor: searchLoading ? "default" : "pointer", fontFamily: "'Space Grotesk', sans-serif", opacity: searchLoading ? 0.6 : 1 }}
            >
              {searchLoading ? "Searching…" : "Search"}
            </button>
          </div>
          {searchError && (
            <p style={{ margin: 0, fontSize: "0.62rem", color: "#f87171" }}>{searchError}</p>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
            {searchResults.length === 0 && !searchLoading && searchQuery.trim() ? (
              <p style={{ margin: 0, fontSize: "0.68rem", color: "var(--t-text-muted)" }}>No results.</p>
            ) : (
              searchResults.map((r) => (
                <div key={r.storeId} style={{ display: "flex", alignItems: "center", gap: "0.65rem", padding: "0.6rem 0.7rem", borderRadius: "8px", background: "var(--t-bg-secondary)", border: "1px solid var(--t-border-light)" }}>
                  <div style={{ width: 32, height: 32, borderRadius: 6, background: "var(--t-bg-tertiary)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, overflow: "hidden" }}>
                    {r.icon && !failedIcons.has(r.icon) ? (
                      <img
                        src={r.icon}
                        alt=""
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                        onError={(e) => {
                          setFailedIcons((prev) => { const next = new Set(prev); next.add(r.icon!); return next; });
                          (e.target as HTMLImageElement).style.display = "none";
                        }}
                      />
                    ) : (
                      <Blocks size={14} style={{ color: "var(--t-text-muted)" }} />
                    )}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "baseline", gap: "0.4rem", fontSize: "0.75rem", fontWeight: 500, color: "var(--t-text)" }}>{r.name}</div>
                    {r.description && <p style={{ margin: "2px 0 0", fontSize: "0.62rem", color: "var(--t-text-muted)", lineHeight: 1.3 }}>{r.description}</p>}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.3rem" }}>
                    {isInstalled(r.storeId) ? (
                      <span style={{ fontSize: "0.58rem", color: "#4ade80", fontWeight: 600 }}>Installed</span>
                    ) : installing[r.storeId] ? (
                      <span style={{ fontSize: "0.58rem", color: "var(--t-accent)" }}>Installing…</span>
                    ) : (
                      <>
                        <button
                          onClick={() => void installByStoreId(r.storeId)}
                          style={{ background: "rgba(100,100,255,0.1)", border: "1px solid rgba(100,100,255,0.35)", color: "#7c83ff", borderRadius: "4px", padding: "0.22rem 0.55rem", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
                        >
                          Add to Unstable
                        </button>
                        <button
                          onClick={() => void downloadCrx(r.storeId)}
                          style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.2)", color: "rgba(255,255,255,0.6)", borderRadius: "4px", padding: "0.22rem 0.55rem", fontSize: "0.6rem", cursor: "pointer", fontFamily: "'Space Grotesk', sans-serif" }}
                        >
                          CRX
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// ─── Inline icons (lucide-equivalent, kept self-contained) ──────────────────

function ExtensionsIcon({ size = 16, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
      <rect x="8" y="21" width="8" height="3" rx="1" />
      <line x1="9" y1="7" x2="9" y2="21" />
      <line x1="15" y1="7" x2="15" y2="21" />
    </svg>
  );
}

function Flame({ size = 14, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <path d="M13 2L5 14l3 3L5 22l9-2 9 2-2-18" />
    </svg>
  );
}

function Search({ size = 14, style }: { size?: number; style?: React.CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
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
