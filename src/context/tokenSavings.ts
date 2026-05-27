/** Token savings estimates for bounded graph review context. */

/** Token and character savings summary. */
export interface TokenSavingsEstimate {
  baselineChars: number;
  contextChars: number;
  baselineTokens: number;
  contextTokens: number;
  savedTokens: number;
  savedPercent: number;
}

/** Estimate tokens with chars/4 heuristic used by MVP docs. */
export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

/** Build compact savings metadata from baseline and returned context sizes. */
export function estimateTokenSavings(
  baselineChars: number,
  contextChars: number,
): TokenSavingsEstimate {
  const baselineTokens = estimateTokens(baselineChars);
  const contextTokens = estimateTokens(contextChars);
  const savedTokens = Math.max(0, baselineTokens - contextTokens);
  const savedPercent = baselineTokens === 0 ? 0 : Math.round((savedTokens / baselineTokens) * 100);
  return { baselineChars, contextChars, baselineTokens, contextTokens, savedTokens, savedPercent };
}

/** Format one-line savings summary for panels and prompts. */
export function formatTokenSavings(estimate: TokenSavingsEstimate): string {
  return `tokens baseline≈${estimate.baselineTokens}, context≈${estimate.contextTokens}, saved≈${estimate.savedTokens} (${estimate.savedPercent}%)`;
}
