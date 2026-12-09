// Form pieces: a labelled field and the row layout for order lines.
import type { ReactNode } from "react";

export function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
    </div>
  );
}

export function LineRow({ children }: { children: ReactNode }) {
  return <div className="row">{children}</div>;
}
