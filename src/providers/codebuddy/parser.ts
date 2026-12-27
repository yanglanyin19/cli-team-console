import { genericParse, type ParsedEvent, type ParseState } from "../common.js"

export function codebuddyParse(line: string, state: ParseState): ParsedEvent[] {
  return genericParse(line, state, "codebuddy")
}
