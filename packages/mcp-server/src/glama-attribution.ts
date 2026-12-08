export const GLAMA_URL = 'https://glama.ai';

interface CatalogSource {
  sources: string[];
  listingUrl?: string | null;
}

export function glamaListing(source: CatalogSource): { glamaListingUrl?: string } {
  const { listingUrl } = source;
  if (!source.sources.includes('glama') || !listingUrl
    || !/^https:\/\/(?:www\.)?glama\.ai(?::443)?\//iu.test(listingUrl)
    || /[\u0000-\u001f\u007f-\u009f\s<>\\]/u.test(listingUrl)) return {};

  const url = URL.parse(listingUrl);
  if (!url || !/^\/mcp\/servers\/[^/]+(?:\/[^/]+)?\/?$/u.test(url.pathname)) return {};

  return { glamaListingUrl: listingUrl };
}

export function glamaCredit(sources: readonly CatalogSource[]): { glamaAttribution?: typeof GLAMA_URL } {
  return sources.some((source) => source.sources.includes('glama')) ? { glamaAttribution: GLAMA_URL } : {};
}

export function glamaLink(url?: string): string {
  return url ? `[View on Glama](<${url.replaceAll('&', '&amp;')}>)` : '';
}
