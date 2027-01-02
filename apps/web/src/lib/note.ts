/** What a save did, or why it failed, said under the list. */
export type SaveNote =
  | { readonly tone: "done"; readonly text: string }
  | { readonly tone: "problem"; readonly text: string; readonly stale: boolean };
