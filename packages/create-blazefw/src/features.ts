// ─── Feature registry ─────────────────────────────────────────────────────────

export type FeatureId = 'sync' | 'sidecar' | 'inspector' | 'snapshot' | 'a11y';

export interface FeatureFile {
  /** Relative path inside the new project (e.g. "src/sync-server.ts") */
  path: string;
  content: string;
}

export interface FeatureDeps {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  /** Lines to append to the "scripts" block */
  scripts?: Record<string, string>;
}

export interface FeatureTemplate {
  files: FeatureFile[];
  deps: FeatureDeps;
  /** Printed after scaffold completes */
  note: string;
}

// ─── sync ─────────────────────────────────────────────────────────────────────

function syncTemplate(): FeatureTemplate {
  return {
    deps: {
      dependencies: {
        '@blazefw/core': '^0.2.2',
        '@blazefw/crdt': '^0.1.0',
        '@blazefw/sync-server': '^0.2.1',
      },
    },
    note: 'Start the sync server in a separate terminal (Node 22.13 or newer):\n  node src/sync-server.js',
    files: [
      {
        // The folder has to be there, and what people write doesn't belong in git.
        path: 'data/.gitignore',
        content: '*\n!.gitignore\n',
      },
      {
        // Plain JS, so `node src/sync-server.js` runs on every supported Node.
        path: 'src/sync-server.js',
        content: `import { createSyncServer, Refused } from '@blazefw/sync-server';

const server = createSyncServer({
  port: 4000,
  // Only this computer can connect. Set HOST=0.0.0.0 on a real server.
  host: process.env.HOST ?? 'localhost',
  // Documents stay in this file when everyone has left. On a real server, set
  // SYNC_FILE to a place on a disk that outlives a deploy.
  file: process.env.SYNC_FILE ?? new URL('../data/sync.db', import.meta.url),

  // Runs before anyone gets a document. This app has no login, so everyone may
  // change its one document, and there are no others. With a login, find the user
  // with request.headers.get('cookie') and return 'write', 'read' or throw.
  before({ collection, id }) {
    if (collection === 'demo' && id === 'welcome-doc') return 'write';
    throw new Refused(403, 'Not allowed by before() in src/sync-server.js');
  },
});
await server.ready;

console.log('[sync-server] Listening on ws://localhost:4000/sync');
console.log('[sync-server] before() in this file decides who may use which document.');

// Graceful shutdown
process.on('SIGTERM', () => server.close());
process.on('SIGINT',  () => server.close());
`,
      },
    ],
  };
}

// ─── sidecar ──────────────────────────────────────────────────────────────────

function sidecarTemplate(): FeatureTemplate {
  return {
    deps: {
      dependencies: {
        '@blazefw/sidecar': '^0.1.0',
      },
    },
    note: 'Change <script src="..."> to <script type="text/blazefw" src="..."> for any 3rd-party script you want offloaded.',
    files: [
      {
        path: 'src/sidecar-init.ts',
        content: `import { initSidecar } from '@blazefw/sidecar';

/**
 * Call this once in your app entry point (main.tsx) to activate the
 * Web Worker sidecar. Any <script type="text/blazefw"> tags on the
 * page will be picked up and offloaded to the worker automatically.
 *
 * Example in index.html:
 *   <script type="text/blazefw" src="https://www.googletagmanager.com/gtag.js"></script>
 */
export function startSidecar() {
  return initSidecar({ workerUrl: '/sidecar.worker.js' });
}
`,
      },
    ],
  };
}

// ─── inspector ────────────────────────────────────────────────────────────────

function inspectorTemplate(): FeatureTemplate {
  return {
    deps: {
      devDependencies: {
        '@blazefw/inspector': '^0.1.0',
      },
    },
    note: 'Press Alt+I in the browser to toggle the BlazeFW Inspector overlay.',
    files: [
      {
        path: 'src/inspector-init.ts',
        content: `import { initInspector } from '@blazefw/inspector';

/**
 * Dev-only inspector overlay. Call from main.tsx inside an
 * import.meta.env.DEV guard so it is stripped from production builds.
 *
 * Components annotated with data-blazefw-kind="server|client|boundary|mixed"
 * will be colour-coded directly on the page.
 */
export function startInspector() {
  const inspector = initInspector();

  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.key === 'i') inspector.toggle();
  });

  // Clean up on Vite HMR dispose
  if (import.meta.hot) {
    import.meta.hot.dispose(() => inspector.destroy());
  }

  return inspector;
}
`,
      },
    ],
  };
}

// ─── snapshot ─────────────────────────────────────────────────────────────────

function snapshotTemplate(): FeatureTemplate {
  return {
    deps: {
      dependencies: {
        '@blazefw/snapshot': '^0.1.0',
      },
    },
    note: 'Wrap any stateful component with <SnapshotBoundary> to get automatic time-travel error recovery.',
    files: [
      {
        path: 'src/components/SnapshotWrapper.tsx',
        content: `import { type ReactNode } from 'react';
import { SnapshotBoundary, useSnapshot } from '@blazefw/snapshot';

interface Props<T> {
  initial: T;
  capacity?: number;
  children: (value: T, setValue: (v: T) => void) => ReactNode;
  onRestore?: (data: T) => void;
}

/**
 * Convenience wrapper — combines useSnapshot + SnapshotBoundary.
 * Wrap any component that holds complex state to get automatic
 * time-travel recovery when a render error occurs.
 *
 * Usage:
 *   <SnapshotWrapper initial={myDoc} capacity={5}>
 *     {(doc, setDoc) => <MyEditor value={doc} onChange={setDoc} />}
 *   </SnapshotWrapper>
 */
export function SnapshotWrapper<T>({ initial, capacity = 10, children, onRestore }: Props<T>) {
  const { value, setValue, boundaryProps } = useSnapshot(initial, { maxSnapshots: capacity });

  return (
    <SnapshotBoundary
      {...boundaryProps}
      onRestore={(data, meta) => {
        onRestore?.(data);
        console.warn(\`[SnapshotBoundary] Restored snapshot. \${meta.remaining} remaining.\`, meta.error);
      }}
    >
      {children(value, setValue)}
    </SnapshotBoundary>
  );
}
`,
      },
    ],
  };
}

// ─── a11y ─────────────────────────────────────────────────────────────────────

function a11yTemplate(): FeatureTemplate {
  return {
    deps: {
      dependencies: {
        '@blazefw/a11y': '^0.1.0',
      },
      scripts: {
        'a11y:audit': 'blazefw-a11y dist/index.html',
        'a11y:audit:ci': 'blazefw-a11y dist/index.html --exit-zero',
      },
    },
    note: [
      'Accessibility utilities are ready in @blazefw/a11y.',
      'Audit a built HTML file with: pnpm a11y:audit',
      '(it reads the file without running scripts, so here that is only the page shell)',
      'Add to CI with: pnpm a11y:audit:ci (never blocks the build)',
    ].join('\n  '),
    files: [
      {
        path: 'src/a11y-setup.tsx',
        content: `/**
 * Accessibility setup — import this in your root layout component.
 *
 * Exports:
 *   <A11yLayout>   — wraps children with SkipNav + announces route changes
 *   useFocusTrap   — re-exported for convenience
 *   useAnnouncer   — re-exported for convenience
 */
export {
  useFocusTrap,
  useAnnouncer,
  useReducedMotion,
  VisuallyHidden,
} from '@blazefw/a11y';

export { SkipNavLink, SkipNavContent } from '@blazefw/a11y';

import { type ReactNode } from 'react';
import { SkipNavLink, SkipNavContent } from '@blazefw/a11y';

/**
 * Wrap your root layout with <A11yLayout> to get:
 *  - Skip-to-content link for keyboard users
 *  - A stable aria-live region for announcements (via useAnnouncer)
 *
 * Usage:
 *   <A11yLayout>
 *     <Header />
 *     <main>{children}</main>
 *   </A11yLayout>
 */
export function A11yLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SkipNavLink />
      <SkipNavContent>{children}</SkipNavContent>
    </>
  );
}
`,
      },
    ],
  };
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export const FEATURE_TEMPLATES: Record<FeatureId, () => FeatureTemplate> = {
  sync: syncTemplate,
  sidecar: sidecarTemplate,
  inspector: inspectorTemplate,
  snapshot: snapshotTemplate,
  a11y: a11yTemplate,
};

export const FEATURE_OPTIONS = [
  {
    value: 'sync' as const,
    label: 'Zero-Fetch Sync',
    hint: '@blazefw/core + CRDT + WebSocket sync server',
  },
  {
    value: 'sidecar' as const,
    label: 'Sidecar Worker',
    hint: '@blazefw/sidecar — offloads 3rd-party scripts to a Web Worker',
  },
  {
    value: 'inspector' as const,
    label: 'BlazeFW Inspector',
    hint: '@blazefw/inspector — dev overlay (Alt+I to toggle)',
  },
  {
    value: 'snapshot' as const,
    label: 'Snapshot Boundary',
    hint: '@blazefw/snapshot — auto time-travel error recovery',
  },
  {
    value: 'a11y' as const,
    label: 'Accessibility Layer',
    hint: '@blazefw/a11y + blazefw-a11y compliance CLI',
  },
];
