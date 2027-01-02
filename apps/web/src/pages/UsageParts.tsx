// Shared presentational pieces of the Usage page (Usage.tsx) and its tool-call tab (UsageTools.tsx).
import type { ReactNode } from "react";
import type { Figure } from "../lib/usage-tools.ts";
import styles from "./Usage.module.css";

/** Headline or detail figures, each with its label and whether it is bad news. */
export const Figures = ({
  figures,
  className,
}: {
  readonly figures: ReadonlyArray<Figure>;
  readonly className: string | undefined;
}) => (
  <dl className={className}>
    {figures.map(([label, value, bad]) => (
      <div key={label}>
        <dt>{label}</dt>
        <dd data-bad={bad === true}>{value}</dd>
      </div>
    ))}
  </dl>
);

/** A log table body holding one line: loading, a problem, or nothing to show. */
export const message = (content: ReactNode) => (
  <tbody>
    <tr className={styles["message"]}>
      <td colSpan={6}>{content}</td>
    </tr>
  </tbody>
);
