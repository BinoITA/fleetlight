'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useBrand } from '@/components/BrandProvider';
import { useToast } from '@/components/Toast';
import { copyToClipboard } from '@/lib/copyToClipboard';

interface ModelRef { id: string; backends?: string[]; owned_by?: string }

// Signed-in browsers pass the session cookie, so this works without the key.
async function fetchModelIds(): Promise<ModelRef[]> {
  const res = await fetch('/v1/models');
  if (!res.ok) return [];
  const j = await res.json() as { data?: ModelRef[] };
  return j.data ?? [];
}

export default function ApiDocsPage() {
  const brand = useBrand();
  // The address comes from the live page, so LAN, VPN and proxy URLs all work
  // without a config edit. A placeholder until the browser takes over.
  const [baseUrl, setBaseUrl] = useState('http://dashboard.local:3030');
  const [models, setModels] = useState<ModelRef[]>([]);
  useEffect(() => {
    setBaseUrl(window.location.origin);
    fetchModelIds().then(setModels).catch(() => { /* */ });
  }, []);

  const sampleModel = models[0]?.id ?? '<model id>';
  const key = '<API_KEY>';
  const auth = `-H "Authorization: Bearer ${key}"`;

  return (
    <div className="max-w-[1100px]">
      <div className="mb-6 animate-fade-in">
        <h1 className="text-page-title text-ink">API</h1>
        <p className="text-ink-label text-sm mt-1">
          {brand.name} serves an OpenAI-compatible gateway and an MCP server. A request for a model goes to
          the host that serves it.
        </p>
      </div>

      <Section title="Base URL" subtitle="Taken from the page you are on.">
        <CopyableLine value={`${baseUrl}/v1`} />
      </Section>

      <Section title="Authentication" subtitle="Send the API key as a Bearer token on every /v1 and /api/mcp request. It is the API_KEY setting, or the key the installer printed once. Rotate it with ./install.sh rotate-api-key.">
        <CodeBlock>{`Authorization: Bearer ${key}`}</CodeBlock>
        <p className="text-[12px] text-ink-hint mt-3">
          Without it, the gateway answers 401 with an OpenAI-style error. A request with a body must send
          Content-Length. The size limit is 25 MB on /v1.
        </p>
      </Section>

      <Section title="GET /v1/models" subtitle="The models running on the fleet, one entry per model name. Use it to check an id before you call completions.">
        <CodeTabs
          curl={`curl -s ${baseUrl}/v1/models \\
  ${auth}`}
          python={`from openai import OpenAI
client = OpenAI(base_url="${baseUrl}/v1", api_key="${key}")
for m in client.models.list().data:
    print(m.id)`}
          js={`const res = await fetch('${baseUrl}/v1/models', {
  headers: { Authorization: 'Bearer ${key}' },
});
const { data } = await res.json();
for (const m of data) console.log(m.id);`}
        />
        <ResponseSample sample={`{
  "object": "list",
  "data": [
    {
      "id": "${sampleModel}",
      "object": "model",
      "created": 1738156800,
      "owned_by": "${models[0]?.owned_by ?? 'local'}",
      "backends": ${JSON.stringify(models[0]?.backends ?? ['ollama'])}
    }
  ]
}`} />
      </Section>

      <Section title="Model aliases" subtitle="Stable names that survive model swaps. Set them under Settings, Gateway model aliases, and use them wherever a model id is accepted (chat, embeddings, MCP). Aliases appear in /v1/models with owned_by set to alias.">
        <CodeTabs
          curl={`curl -s ${baseUrl}/v1/chat/completions \\
  ${auth} \\
  -H 'Content-Type: application/json' \\
  -d '{"model": "my-chat", "messages": [{"role": "user", "content": "Say hi."}]}'`}
          python={`from openai import OpenAI
client = OpenAI(base_url="${baseUrl}/v1", api_key="${key}")
resp = client.chat.completions.create(
    model="my-chat",  # an alias, resolved by the gateway
    messages=[{"role": "user", "content": "Say hi."}],
)`}
          js={`import OpenAI from 'openai';
const client = new OpenAI({ baseURL: '${baseUrl}/v1', apiKey: '${key}' });
const resp = await client.chat.completions.create({
  model: 'my-chat', // an alias, resolved by the gateway
  messages: [{ role: 'user', content: 'Say hi.' }],
});`}
        />
      </Section>

      <Section title="POST /v1/chat/completions" subtitle="A standard OpenAI chat-completions body. Streaming and non-streaming responses pass through unchanged. The gateway timeout is 5 minutes.">
        <h3 className="fl-label-hint mt-1 mb-2">Non-streaming</h3>
        <CodeTabs
          curl={`curl -s ${baseUrl}/v1/chat/completions \\
  ${auth} \\
  -H 'Content-Type: application/json' \\
  -d '{
    "model": "${sampleModel}",
    "messages": [{"role": "user", "content": "Say hi."}]
  }'`}
          python={`from openai import OpenAI
client = OpenAI(base_url="${baseUrl}/v1", api_key="${key}")
resp = client.chat.completions.create(
    model="${sampleModel}",
    messages=[{"role": "user", "content": "Say hi."}],
)
print(resp.choices[0].message.content)`}
          js={`import OpenAI from 'openai';
const client = new OpenAI({ baseURL: '${baseUrl}/v1', apiKey: '${key}' });
const resp = await client.chat.completions.create({
  model: '${sampleModel}',
  messages: [{ role: 'user', content: 'Say hi.' }],
});
console.log(resp.choices[0].message.content);`}
        />

        <h3 className="fl-label-hint mt-5 mb-2">Streaming (SSE)</h3>
        <CodeTabs
          curl={`curl -N ${baseUrl}/v1/chat/completions \\
  ${auth} \\
  -H 'Content-Type: application/json' \\
  -d '{
    "model": "${sampleModel}",
    "messages": [{"role": "user", "content": "Count to five."}],
    "stream": true
  }'`}
          python={`from openai import OpenAI
client = OpenAI(base_url="${baseUrl}/v1", api_key="${key}")
stream = client.chat.completions.create(
    model="${sampleModel}",
    messages=[{"role": "user", "content": "Count to five."}],
    stream=True,
)
for chunk in stream:
    delta = chunk.choices[0].delta.content
    if delta: print(delta, end='', flush=True)`}
          js={`import OpenAI from 'openai';
const client = new OpenAI({ baseURL: '${baseUrl}/v1', apiKey: '${key}' });
const stream = await client.chat.completions.create({
  model: '${sampleModel}',
  messages: [{ role: 'user', content: 'Count to five.' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}`}
        />
      </Section>

      <Section title="POST /v1/embeddings" subtitle="A standard OpenAI embeddings body, sent to a host that serves an embedding model.">
        <CodeTabs
          curl={`curl -s ${baseUrl}/v1/embeddings \\
  ${auth} \\
  -H 'Content-Type: application/json' \\
  -d '{"model": "<embedding model id>", "input": "Hello"}'`}
          python={`from openai import OpenAI
client = OpenAI(base_url="${baseUrl}/v1", api_key="${key}")
resp = client.embeddings.create(model="<embedding model id>", input="Hello")
print(len(resp.data[0].embedding))`}
          js={`const res = await fetch('${baseUrl}/v1/embeddings', {
  method: 'POST',
  headers: { Authorization: 'Bearer ${key}', 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: '<embedding model id>', input: 'Hello' }),
});
console.log((await res.json()).data[0].embedding.length);`}
        />
      </Section>

      <Section title="Errors" subtitle="OpenAI error shape. 401: missing or wrong API key. 404: no online host serves the model id. 502: the host's agent did not respond.">
        <ResponseSample sample={`{
  "error": {
    "message": "Model 'unknown-model' not found",
    "type": "invalid_request_error",
    "code": 404
  }
}`} />
      </Section>

      <Section title="MCP" subtitle="The same API key works for the MCP server over HTTP. A GET on the URL lists the tools.">
        <CodeBlock>{`claude mcp add --transport http ${brand.mcpName} ${baseUrl}/api/mcp \\
  --header "Authorization: Bearer ${key}"`}</CodeBlock>
        <p className="text-[12px] text-ink-label mt-3 leading-relaxed">
          Tools: {['list_models', 'chat', 'embeddings', 'fleet_status', 'recommend_model'].map((t, i) => (
            <span key={t}>{i > 0 && ', '}<code className="inline-code">{`${brand.mcpName}.${t}`}</code></span>
          ))}.
        </p>
      </Section>

      <Section title="Observability" subtitle="Every gateway request is logged and shown on Analytics, with requests per day, p50 and p95 latency and recent errors. Logs are kept for 7 days.">
        <Link href="/analytics" className="text-[12px] text-status-info hover:underline">
          Open Analytics
        </Link>
      </Section>
    </div>
  );
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="mb-8 animate-slide-up">
      <div className="fl-label mb-1">{title}</div>
      {subtitle && <p className="text-[12px] text-ink-hint mb-3 max-w-[820px]">{subtitle}</p>}
      <div className="fl-card p-4">{children}</div>
    </section>
  );
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="bg-card-alt border border-border-light rounded-btn p-3 overflow-x-auto text-code text-ink leading-relaxed"><code>{children}</code></pre>
  );
}

function CopyableLine({ value }: { value: string }) {
  const toast = useToast();
  return (
    <div className="flex items-center gap-2 bg-card-alt border border-border-light rounded-btn px-3 py-2">
      <code className="text-code text-ink-label flex-1 truncate">{value}</code>
      <button
        onClick={async () => {
          if (await copyToClipboard(value)) toast.success('Copied');
          else toast.error('Copy failed');
        }}
        className="text-[10px] px-2 py-1 rounded-btn border border-border bg-card hover:bg-card-active transition-colors font-medium"
      >
        Copy
      </button>
    </div>
  );
}

type Lang = 'curl' | 'python' | 'js';

function CodeTabs({ curl, python, js }: { curl: string; python: string; js: string }) {
  const [lang, setLang] = useState<Lang>('curl');
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const sample = lang === 'curl' ? curl : lang === 'python' ? python : js;

  const onCopy = async () => {
    if (await copyToClipboard(sample)) {
      setCopied(true);
      toast.success('Copied');
      setTimeout(() => setCopied(false), 1500);
    } else {
      toast.error('Copy failed');
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="tab-group">
          {(['curl', 'python', 'js'] as Lang[]).map(l => (
            <button
              key={l}
              onClick={() => setLang(l)}
              className={lang === l ? 'tab tab-active' : 'tab'}
            >
              {l === 'js' ? 'JavaScript' : l}
            </button>
          ))}
        </div>
        <button
          onClick={onCopy}
          className="text-[10px] px-2 py-1 rounded-btn border border-border bg-card hover:bg-card-active transition-colors font-medium"
        >
          {copied ? '✓ Copied' : 'Copy'}
        </button>
      </div>
      <pre className="bg-card-alt border border-border-light rounded-btn p-3 overflow-x-auto text-code text-ink leading-relaxed"><code>{sample}</code></pre>
    </div>
  );
}

function ResponseSample({ sample }: { sample: string }) {
  return (
    <div className="mt-3">
      <div className="fl-label-hint mb-1.5">Sample response</div>
      <pre className="bg-card-alt border border-border-light rounded-btn p-3 overflow-x-auto text-code text-ink-label leading-relaxed"><code>{sample}</code></pre>
    </div>
  );
}
