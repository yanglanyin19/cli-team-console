import { genericParse, type ParsedEvent, type ParseState } from "../common.js"

export function qwenParse(line: string, state: ParseState): ParsedEvent[] {
  return genericParse(line, state, "qwen")
}
