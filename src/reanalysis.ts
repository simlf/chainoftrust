/**
 * Floor on how often one repository can be freshly re-analysed.
 *
 * Only bites the deliberate-refresh path (see handleAnalyse in index.ts): a
 * bare repository or package submission with a report already on file is served
 * that report by default, not re-run, however many times the same URL is
 * pasted. This is what stops a visitor who does ask for a refresh from turning
 * a busy repository's traffic into unbounded fresh collections. It composes
 * with the per-IP analysis and submission counters rather than replacing them;
 * both still apply once this floor is cleared.
 */
export const MIN_REANALYSIS_INTERVAL_MS = 60 * 60 * 1000;
