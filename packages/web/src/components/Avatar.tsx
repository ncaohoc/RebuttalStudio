import React from "react";

export const Avatar: React.FC<{ name: string; color?: string; active?: boolean }> = ({ name, color, active }) => (
  <span
    className={`avatar ${active ? "active" : ""}`}
    style={{ "--avatar-color": color ?? "var(--text-2)" } as React.CSSProperties}
    aria-hidden="true"
  >
    {name.trim().charAt(0).toUpperCase()}
  </span>
);
