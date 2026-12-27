import { claudeCompatibleParse, type ParsedEvent, type ParseState } from "../common.js"

export function qoderParse(line: string, state: ParseState): ParsedEvent[] {
  return claudeCompatibleParse(line, state, "qoder")
}
