import React, { useEffect, useRef, type ReactNode } from "react";
import { motion } from "framer-motion";

export interface ContextMenuItem {
  label?: string;
  icon?: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  separator?: boolean;
}

export interface ContextMenuProps {
  items: ContextMenuItem[];
  position: { x: number; y: number };
  onClose: () => void;
}

/**
 * Context menu with the exact same UI styling as the tab context menu
 * (dark background, border, hover states, Space Grotesk font, small text).
 */
export function ContextMenu({ items, position, onClose }: ContextMenuProps) {
  const menuRef = React.useRef<HTMLDivElement>(null);
  const backdropRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [onClose]);

  return (
    <>
      {/* Full-screen backdrop: clicking it (including over the proxied iframe) closes the menu. */}
      <motion.div
        ref={backdropRef}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 1999,
          background: "rgba(0,0,0,0.15)",
          backdropFilter: "blur(2px)",
        }}
        onMouseDown={onClose}
      />
      <motion.div
        ref={menuRef}
        initial={{ opacity: 0, scale: 0.95, y: -4 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: -4 }}
        transition={{ type: "spring", stiffness: 400, damping: 25 }}
        style={{
          position: "fixed",
          top: position.y,
          left: position.x,
          zIndex: 2000,
          background: "#111",
          border: "1px solid #222",
          borderRadius: "14px",
          overflow: "hidden",
          boxShadow: "0 4px 16px rgba(0,0,0,0.5)",
          minWidth: 160,
          fontFamily: "'Space Grotesk', sans-serif",
        }}
      >
      {items.map((item, i) => {
        if (item.separator) {
          return (
            <div key={i} style={{ height: 1, background: "#222", margin: "0.2rem 0" }} />
          );
        }
        return (
          <motion.button
            key={i}
            whileHover={{ background: "#1a1a1a" }}
            disabled={item.disabled}
            onClick={() => { if (item.disabled) return; onClose(); item.onClick?.(); }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.45rem",
              width: "100%",
              background: "transparent",
              border: "none",
              color: item.disabled ? "rgba(255,255,255,0.25)" : "rgba(255,255,255,0.75)",
              fontSize: "0.7rem",
              fontFamily: "'Space Grotesk', sans-serif",
              cursor: item.disabled ? "not-allowed" : "pointer",
              padding: "0.45rem 0.7rem",
              textAlign: "left",
              letterSpacing: "0.02em",
            }}
          >
            {item.icon && (
              <span style={{ opacity: 0.7, flexShrink: 0, marginRight: "0.45rem" }}>{item.icon}</span>
            )}
            {item.label}
          </motion.button>
        );
      })}
    </motion.div>
    </>
  );
}
