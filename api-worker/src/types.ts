import type { Context } from "hono";
import type { CatalogService } from './endpoints/mcp';

/** Wrangler generates an untyped Service for a binding to a separate repository. */
export type Bindings = Omit<Cloudflare.Env, 'CATALOG'> & { CATALOG: CatalogService };
export type AppContext = Context<{ Bindings: Bindings }>;
