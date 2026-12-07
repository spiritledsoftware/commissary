import { isJsonArray, type Json, tryParseJson } from "@commissary/json";

/** Parses JSON test input and throws loudly if the fixture string is malformed. */
export const parseJson = (text: string): Json => {
  const value = tryParseJson(text);

  if (value === undefined) throw new Error(`malformed test JSON: ${text.slice(0, 120)}`);

  return value;
};

/** Returns `value` as a `Json[]` when it is an array, else `[]`. */
export const jsonArray = (value: Json | undefined): Json[] => (isJsonArray(value) ? value : []);

/** Extracts parsed JSON payloads from SSE `data:` lines in `chunk`. */
export const sseDataEvents = (chunk: string): Json[] =>
  chunk.split("\n").flatMap((line) => {
    if (!line.startsWith("data:")) return [];
    const data = tryParseJson(line.slice(5).trim());

    return data === undefined ? [] : [data];
  });
