import React, { useRef } from "react";

interface Props {
  label: React.ReactNode;
  title: string;
  active?: boolean; // Highlights the button when a non-default choice is in effect
  children: React.ReactNode;
}

/** Small disclosure menu that opens upwards and closes on Escape, outside click or focus loss. */
export const PopoverMenu: React.FC<Props> = ({ label, title, active, children }) => {
  const ref = useRef<HTMLDetailsElement>(null);
  const close = () => {
    if (ref.current) ref.current.open = false;
  };
  return (
    <details
      ref={ref}
      className="popover"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) close();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        close();
        ref.current?.querySelector("summary")?.focus();
      }}
    >
      <summary className={`btn btn-sm ${active ? "btn-warn" : "btn-ghost"}`} title={title}>
        {label}
      </summary>
      <div className="popover-panel" tabIndex={-1}>
        {children}
      </div>
    </details>
  );
};
