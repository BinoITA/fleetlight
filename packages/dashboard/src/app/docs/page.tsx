'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useBrand } from '@/components/BrandProvider';

// Short in-app docs. The full manual (install, configuration, architecture,
// security) lives in the repository README.
export default function DocsPage() {
  const brand = useBrand();
  const [baseUrl, setBaseUrl] = useState('http://dashboard.local:3030');

  useEffect(() => {
    setBaseUrl(window.location.origin);
  }, []);

  return (
    <div className="max-w-[820px]">
      <div className="mb-8 animate-fade-in">
        <h1 className="text-page-title text-ink">Documentation</h1>
        <p className="text-ink-label text-sm mt-1">
          {brand.name} monitors the machines that serve your AI models. An agent on each machine reports
          metrics, model servers and services. This dashboard shows them, raises alerts, proposes fixes for
          common failures, and routes OpenAI-compatible requests to the host that serves the model. The full
          documentation (install, configuration, architecture and security) is in the project README.
        </p>
      </div>

      <Section id="gateway" title="API gateway (/v1)">
        <p>
          Point any OpenAI client at <Code>{`${baseUrl}/v1`}</Code>. The model id picks the host. Requests
          need the API key as a Bearer token: the <Code>API_KEY</Code> setting, or the key the installer printed.
          The <Anchor href="/api-docs">API page</Anchor> has more examples.
        </p>
        <CodeBlock>{`curl -s ${baseUrl}/v1/models \\
  -H "Authorization: Bearer <API_KEY>"

curl -s ${baseUrl}/v1/chat/completions \\
  -H "Authorization: Bearer <API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "<model id>", "messages": [{"role": "user", "content": "Say hi."}]}'`}</CodeBlock>
      </Section>

      <Section id="mcp" title="MCP server">
        <p>
          The dashboard is also an MCP server over HTTP at <Code>{`${baseUrl}/api/mcp`}</Code>, with the same
          API key. Tools are named <Code>{`${brand.mcpName}.<tool>`}</Code>: <Code>list_models</Code>,{' '}
          <Code>chat</Code>, <Code>embeddings</Code>, <Code>fleet_status</Code> and <Code>recommend_model</Code>.
        </p>
        <CodeBlock>{`claude mcp add --transport http ${brand.mcpName} ${baseUrl}/api/mcp \\
  --header "Authorization: Bearer <API_KEY>"`}</CodeBlock>
      </Section>

      <Section id="agents" title="Agents">
        <p>
          Each machine runs the agent (default port <Code>3001</Code>) with <Code>DASHBOARD_URL</Code>,{' '}
          <Code>MACHINE_ID</Code> and <Code>AGENT_TOKEN</Code>, and optionally <Code>MACHINE_NAME</Code> and{' '}
          <Code>MACHINE_SITE</Code> (a free-text tag the dashboard groups machines by). On the dashboard host,{' '}
          <Code>./install.sh print-agent-token &lt;machine-id&gt;</Code> prints the install command for a machine.
          The <Anchor href="/settings">Settings</Anchor> page lists the agent&apos;s environment variables.
        </p>
      </Section>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="mb-10 scroll-mt-6 animate-slide-up">
      <h2 className="text-section-title text-ink mb-3 pb-2 border-b border-border">{title}</h2>
      <div className="space-y-3 text-[13px] text-ink-label leading-relaxed">{children}</div>
    </section>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="inline-code">{children}</code>;
}

function Anchor({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="text-status-info hover:underline">
      {children}
    </Link>
  );
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="bg-card-alt border border-border-light rounded-btn p-3 overflow-x-auto text-code text-ink leading-relaxed my-2"><code>{children}</code></pre>
  );
}
