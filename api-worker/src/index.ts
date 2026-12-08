import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { handleMcp } from './endpoints/mcp';
import { getSnapshotManifest, getSnapshotData, getSnapshotBrotliData } from './endpoints/snapshot';
import { AppContext, Bindings } from './types';

const app = new Hono<{ Bindings: Bindings }>();

app.use('/api/*', cors());

app.onError((err, c) => {
	console.error(`[Error]: ${err.message}`, err.stack);
	if (err instanceof HTTPException) {
		return err.getResponse();
	}
	return c.json({ error: 'Internal Server Error', message: err.message }, 500);
});

const apiV1 = new Hono<{ Bindings: Bindings }>();

apiV1.get('/snapshot/manifest.json', getSnapshotManifest);
apiV1.get('/snapshot/data.sqlite.gz', getSnapshotData);
apiV1.get('/snapshot/data.sqlite.br', getSnapshotBrotliData);

const deprecatedMcpHandler = (c: any) => {
  return c.json({
    error: 'Deprecated',
    message: 'This legacy MCP route is retired. Use https://mcpfinder.dev/mcp for Streamable HTTP or run `npx -y @mcpfinder/server` for local stdio.',
  }, 410);
};

apiV1.all('/mcp', deprecatedMcpHandler);
apiV1.all('/mcp/sse', deprecatedMcpHandler);

app.route('/api/v1', apiV1);
app.all('/mcp', async (c) => {
  const response = await handleMcp(c.req.raw, c.env.CATALOG, c.env.MCP_RATE_LIMIT);
  response.headers.set('Cache-Control', 'no-store');
  return response;
});

app.get('/', (c) =>
  c.text(
    'MCPfinder support endpoints. Use /mcp for Streamable HTTP or run `npx -y @mcpfinder/server` for local stdio.',
  ),
);

const apiInfoPage = (c: AppContext) => {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MCPfinder API</title>
  <style>
    body { 
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; 
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
      margin: 0;
      padding: 40px 20px;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .container {
      background: rgba(255, 255, 255, 0.1);
      backdrop-filter: blur(10px);
      border-radius: 16px;
      padding: 40px;
      text-align: center;
      max-width: 500px;
      border: 1px solid rgba(255, 255, 255, 0.2);
    }
    h1 { font-size: 2rem; margin-bottom: 1rem; }
    p { font-size: 1.1rem; line-height: 1.6; margin-bottom: 1.5rem; }
    .api-examples {
      background: rgba(0, 0, 0, 0.2);
      border-radius: 8px;
      padding: 1rem;
      margin: 1.5rem 0;
      text-align: left;
    }
    .api-examples code {
      display: block;
      margin: 0.5rem 0;
      color: #22d3ee;
      font-family: 'Monaco', monospace;
      font-size: 0.9rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>MCPfinder Support API</h1>
    <p>Use <code>https://mcpfinder.dev/mcp</code> for Streamable HTTP or run <code>npx -y @mcpfinder/server</code> for local stdio.</p>
    
    <div class="api-examples">
      <code>GET /api/v1/snapshot/manifest.json</code>
      <code>GET /api/v1/snapshot/data.sqlite.gz?sha=&lt;manifest sha256&gt;</code>
      <code>GET /api/v1/snapshot/data.sqlite.br?sha=&lt;manifest brotli.sha256&gt;</code>
    </div>
    <p>Take both <code>sha</code> values from the manifest; <code>data.sqlite.br</code> requires one, and is only published when the manifest carries a <code>brotli</code> block.</p>
    
    <p>For full documentation and examples, visit <a href="https://mcpfinder.dev" style="color: #22d3ee;">mcpfinder.dev</a>.</p>
  </div>
</body>
</html>`;
  
  return c.html(html);
};

// Serve the info page with and without the trailing slash.
app.get('/api', apiInfoPage);
app.get('/api/', apiInfoPage);

export default {
	fetch: app.fetch.bind(app),
};
