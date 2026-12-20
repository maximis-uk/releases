export const downloadNames: Record<string, string> = {
  ppmcp: 'Power Platform MCP',
  ppanalyser: 'Power Platform Analyser',
};

export function downloadName(productId: string): string {
  return downloadNames[productId] ?? productId;
}
