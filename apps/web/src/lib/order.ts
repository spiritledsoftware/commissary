/** Code-unit string order (`a` before `b`), for deterministic sorted lists. */
export const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
