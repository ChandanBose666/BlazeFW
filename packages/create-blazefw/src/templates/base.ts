import type { FeatureId } from '../features.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BaseTemplateOptions {
  projectName: string;
  features: FeatureId[];
}

// ─── package.json ─────────────────────────────────────────────────────────────

export function packageJson(opts: BaseTemplateOptions): string {
  const { projectName } = opts;

  return JSON.stringify(
    {
      name: projectName,
      version: '0.0.1',
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite',
        // The site goes to dist/, the server that answers its calls to dist-server/.
        build: 'tsc && vite build && vite build --ssr',
        start: 'node dist-server/server.js',
      },
      dependencies: {
        '@blazefw/primitives': '^0.1.0',
        '@blazefw/server': '^0.2.1',
        '@blazefw/web': '^0.1.6',
        react: '^18.3.1',
        'react-dom': '^18.3.1',
      },
      devDependencies: {
        '@blazefw/compiler': '^0.3.0',
        '@blazefw/vite-plugin': '^0.3.0',
        '@types/node': '^22.0.0',
        '@types/react': '^18',
        '@types/react-dom': '^18',
        '@vitejs/plugin-react': '^4.3.0',
        typescript: '^5.4.0',
        vite: '^5.0.0',
      },
    },
    null,
    2,
  );
}

// ─── vite.config.ts ───────────────────────────────────────────────────────────

/**
 * Generates vite.config.ts. The BlazeFW plugin defaults every pillar to "on",
 * so we explicitly disable the ones the user didn't pick — most importantly
 * `sync: false`, which stops the plugin trying to reach a WebSocket server that
 * isn't running.
 */
export function viteConfig(features: FeatureId[]): string {
  const disabled: string[] = [];
  if (!features.includes('sync')) disabled.push('sync: false');
  if (!features.includes('sidecar')) disabled.push('sidecar: false');
  if (!features.includes('inspector')) disabled.push('inspector: false');

  const pluginCall =
    disabled.length > 0
      ? `blazefw({ ${disabled.join(', ')} })`
      : 'blazefw()';

  // useSync connects to /sync on the page's own address.
  const serverConfig = features.includes('sync')
    ? `
  server: {
    proxy: { '/sync': { target: 'ws://localhost:4000', ws: true } },
    // Vite's own list, and the file with the documents. Otherwise dev would serve it.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', 'sync.db*'] },
  },`
    : '';

  return `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { blazefw } from '@blazefw/vite-plugin';

export default defineConfig({
  plugins: [
    react(),
    ${pluginCall},
  ],${serverConfig}
});
`;
}

// ─── tsconfig.json ────────────────────────────────────────────────────────────

export function tsConfig(): string {
  // `vite/client` provides ambient `import.meta.hot` / `import.meta.env`.
  // `node` is for server code: a .blazefw.tsx file can use process.env and node:*.
  const types = ['vite/client', 'node'];

  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        types,
        skipLibCheck: true,
        moduleResolution: 'bundler',
        allowImportingTsExtensions: true,
        resolveJsonModule: true,
        isolatedModules: true,
        noEmit: true,
        jsx: 'react-jsx',
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        noFallthroughCasesInSwitch: true,
      },
      include: ['src'],
    },
    null,
    2,
  );
}

// ─── index.html ───────────────────────────────────────────────────────────────

export function indexHtml(projectName: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${projectName}</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
      body { font-family: system-ui, -apple-system, sans-serif; background: #0f0f0f; color: #f3f4f6; }
      :root {
        --blazefw-background: #0f0f0f;
        --blazefw-surface: #1a1a1a;
        --blazefw-border: #2a2a2a;
        --blazefw-primary: #818cf8;
        --blazefw-primary-fg: #0f0f0f;
        --blazefw-secondary: #374151;
        --blazefw-secondary-fg: #d1d5db;
        --blazefw-success: #22c55e;
        --blazefw-warning: #f59e0b;
        --blazefw-danger: #ef4444;
        --blazefw-danger-fg: #0f0f0f;
        --blazefw-muted: #374151;
        --blazefw-muted-fg: #9ca3af;
      }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;
}

// ─── src/main.tsx ─────────────────────────────────────────────────────────────

export function mainTsx(): string {
  return `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.blazefw.js';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`;
}

// ─── src/App.blazefw.tsx — Dashboard ─────────────────────────────────────────

const FEATURE_CARDS: Record<FeatureId, { emoji: string; label: string; desc: string }> = {
  sync: {
    emoji: '⚡',
    label: 'Zero-Fetch Sync',
    desc: 'State syncs over CRDT-powered WebSocket. No fetch() calls needed.',
  },
  sidecar: {
    emoji: '🔀',
    label: 'Sidecar Worker',
    desc: '3rd-party scripts run in a Web Worker — main thread stays fast.',
  },
  inspector: {
    emoji: '🔍',
    label: 'BlazeFW Inspector',
    desc: 'Alt+I shows a colour-coded overlay of server/client/boundary components.',
  },
  snapshot: {
    emoji: '⏪',
    label: 'Snapshot Boundary',
    desc: 'Render errors auto-rewind to the last good state via ring buffer.',
  },
  a11y: {
    emoji: '♿',
    label: 'Accessibility Layer',
    desc: 'Runtime a11y hooks + blazefw-a11y CLI audits WCAG 2.1 AA compliance.',
  },
};

export function appComponent(opts: BaseTemplateOptions): string {
  const { projectName, features } = opts;

  const featureCardJsx = features.length === 0
    ? ''
    : `
      {/* ── Active pillars ───────────────────────────────────────────── */}
      <Stack direction="column" gap={3}>
        <Text variant="label" color="muted-fg">Active pillars</Text>
        <Stack direction="row" gap={4} wrap>
${features.map((f) => {
  const card = FEATURE_CARDS[f];
  return `          <Stack direction="column" gap={2} padding={4} background="surface" radius="md" flex={1}>
            <Text variant="title">${card.emoji}</Text>
            <Text variant="label">${card.label}</Text>
            <Text variant="caption" color="muted-fg">${card.desc}</Text>
          </Stack>`;
}).join('\n')}
        </Stack>
      </Stack>
`;

  const syncNote = features.includes('sync')
    ? `\n      {/* ── Sync status ───────────────────────────────────────────────── */}
      <Stack direction="row" gap={3} padding={4} background="surface" radius="md" align="center">
        <Text variant="body">{status === 'connected' ? '🟢' : '⚪'}</Text>
        <Stack direction="column" gap={1}>
          <Text variant="label">Zero-Fetch Sync</Text>
          <Text variant="caption" color="muted-fg">
            {doc.ping
              ? \`Last ping \${doc.ping}\${saved ? ', saved' : ''}. Every open tab shows it, and it is still here after the last one closes.\`
              : status === 'connected'
                ? 'Connected. Press Ping, and every open tab shows it.'
                : 'Not connected. Start the server with node src/sync-server.js.'}
          </Text>
        </Stack>
        <Action size="sm" onPress={() => ping('ping', new Date().toLocaleTimeString())}>Ping</Action>
      </Stack>\n`
    : '';

  const syncImport = features.includes('sync')
    ? `import { useSync } from '@blazefw/core';\n`
    : '';

  const syncServer = features.includes('sync')
    ? `
// In dev, vite.config.ts passes /sync on. A built app needs the sync server's address.
const serverUrl = import.meta.env.DEV ? undefined : 'ws://localhost:4000/sync';
`
    : '';

  const syncHook = features.includes('sync')
    ? `\n  const [doc, ping, status, saved] = useSync('demo', 'welcome-doc', { serverUrl });\n`
    : '';

  return `import { useState } from 'react';
${syncImport}import { Stack, Text, Action } from '@blazefw/web';
${syncServer}
// Uses process, which only a server has. So this stays on the server, and the
// button below gets a call to it instead. Anyone who can open the page can call it.
export async function serverUptime() {
  return Math.round(process.uptime());
}

export function App() {
  const [count, setCount] = useState(0);
  const [step, setStep] = useState(1);
  const [uptime, setUptime] = useState<number>();${syncHook}
  return (
    <Stack direction="column" gap={6} padding={8} background="background">

      {/* ── Header ───────────────────────────────────────────────────── */}
      <Stack direction="column" gap={2}>
        <Text variant="display" color="primary">${projectName}</Text>
        <Text variant="body" color="muted-fg">
          Powered by BlazeFW. This page and its server function are in one file.
        </Text>
      </Stack>

      {/* ── Counter demo ─────────────────────────────────────────────── */}
      <Stack direction="column" gap={3} padding={6} background="surface" radius="md">
        <Text variant="label" color="muted-fg">Counter — using semantic primitives</Text>
        <Stack direction="row" gap={4} align="center">
          <Action variant="secondary" onPress={() => setCount((c) => c - step)}>− {step}</Action>
          <Text variant="display">{count}</Text>
          <Action variant="primary" onPress={() => setCount((c) => c + step)}>+ {step}</Action>
          <Action variant="ghost" onPress={() => setCount(0)}>Reset</Action>
        </Stack>
        <Stack direction="row" gap={2} align="center">
          <Text variant="caption" color="muted-fg">Step:</Text>
          {[1, 5, 10].map((s) => (
            <Action
              key={s}
              variant={step === s ? 'primary' : 'ghost'}
              size="xs"
              onPress={() => setStep(s)}
            >
              {s}
            </Action>
          ))}
        </Stack>
      </Stack>

      {/* ── Server function ──────────────────────────────────────────── */}
      <Stack direction="row" gap={3} padding={4} background="surface" radius="md" align="center">
        <Stack direction="column" gap={1}>
          <Text variant="label">Server function</Text>
          <Text variant="caption" color="muted-fg">
            {uptime === undefined
              ? 'serverUptime() is in the same file as this button, and runs on the server.'
              : \`The server has been up for \${uptime} seconds.\`}
          </Text>
        </Stack>
        <Action size="sm" onPress={async () => setUptime(await serverUptime())}>Ask the server</Action>
      </Stack>
${syncNote}${featureCardJsx}
      {/* ── Next steps ───────────────────────────────────────────────── */}
      <Stack direction="column" gap={3} padding={4} background="surface" radius="md">
        <Text variant="label">Next steps</Text>
        <Stack direction="column" gap={2}>
          <Text variant="body" color="muted-fg">
            Edit <Text variant="code">src/App.blazefw.tsx</Text>. The compiler splits it: after a build,{' '}
            <Text variant="code">dist-server/</Text> has the server function and{' '}
            <Text variant="code">dist/</Text> has a call to it.
          </Text>
          <Text variant="body" color="muted-fg">
            Add more UI with <Text variant="code">Stack</Text>, <Text variant="code">Text</Text>,{' '}
            <Text variant="code">Action</Text>, and <Text variant="code">Input</Text> from{' '}
            <Text variant="code">@blazefw/web</Text>.
          </Text>
          <Action
            variant="link"
            href="https://github.com/ChandanBose666/BlazeFW"
            external
          >
            Read the docs →
          </Action>
        </Stack>
      </Stack>

    </Stack>
  );
}
`;
}
