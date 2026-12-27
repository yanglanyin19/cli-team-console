import { claudeCompatibleParse, type ParsedEvent, type ParseState } from "../common.js"

export function doubaoParse(line: string, state: ParseState): ParsedEvent[] {
  return claudeCompatibleParse(line, state, "doubao")
}
