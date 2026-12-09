// Card: the frame every widget sits in. A title, an optional subtitle and
// actions on the right, then the content. Loading and error states look the
// same in every widget.
import type { ReactNode } from "react";

export interface CardProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Controls on the right of the title, for example a period switcher. */
  actions?: ReactNode;
  children?: ReactNode;
}

export function Card({ title, subtitle, actions, children }: CardProps) {
  return (
    <section className="card">
      <header className="head">
        <div>
          <h1>{title}</h1>
          {subtitle && <div className="muted">{subtitle}</div>}
        </div>
        {actions}
      </header>
      {children}
    </section>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <section className="card" aria-busy="true">
      <p className="muted">Loading {what}…</p>
    </section>
  );
}

export function ErrorCard({ message }: { message: string }) {
  return (
    <section className="card">
      <p className="error" role="alert">{message}</p>
    </section>
  );
}

/** A one-line message inside a card: tone "error" is announced to screen readers. */
export function Notice({ tone = "muted", children }: { tone?: "muted" | "error" | "success"; children: ReactNode }) {
  return <p className={tone} role={tone === "error" ? "alert" : undefined}>{children}</p>;
}

export function Footer({ left, right }: { left?: ReactNode; right?: ReactNode }) {
  return (
    <div className="footer">
      <span>{left}</span>
      {right}
    </div>
  );
}
