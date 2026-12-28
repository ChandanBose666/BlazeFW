/**
 * Regression tests for the project scaffolder.
 *
 * These exist primarily to lock down the production-blocker fixes:
 *   - vite.config.ts must call `blazefw(...)` ONCE (not `blazefw()()`)
 *   - generated package.json must include @vitejs/plugin-react and @blazefw/compiler
 *   - feature selections must flow into the plugin options (`sync: false` etc.)
 *
 * Run with: `node --test dist` (after `tsc`). No test framework dependency —
 * uses Node's built-in `node:test` runner.
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FEATURE_TEMPLATES, type FeatureId } from './features.js';
import { mergePackageJson, scaffold } from './scaffold.js';

const ROOT = mkdtempSync(join(tmpdir(), 'blazefw-scaffold-'));
let counter = 0;

after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function run(features: FeatureId[]) {
  const destDir = join(ROOT, `proj-${counter++}`);
  mkdirSync(destDir, { recursive: true });
  scaffold({ destDir, projectName: 'demo-app', features });
  const read = (rel: string) => readFileSync(join(destDir, rel), 'utf8');
  return {
    destDir,
    viteConfig: read('vite.config.ts'),
    pkg: JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    },
    appComponent: read('src/App.blazefw.tsx'),
    read,
  };
}

describe('scaffold — vite.config.ts', () => {
  it('never emits the double-invocation bug blazefw()()', () => {
    for (const features of [[], ['sync'], ['sync', 'sidecar', 'inspector', 'snapshot', 'a11y']] as FeatureId[][]) {
      assert.doesNotMatch(run(features).viteConfig, /blazefw\(\)\(\)/);
    }
  });

  it('imports @vitejs/plugin-react and calls react()', () => {
    const { viteConfig } = run([]);
    assert.match(viteConfig, /import react from '@vitejs\/plugin-react'/);
    assert.match(viteConfig, /react\(\),/);
  });

  it('disables sync/sidecar/inspector when no features are selected', () => {
    const { viteConfig } = run([]);
    assert.match(viteConfig, /blazefw\(\{[^}]*\}\)/);
    assert.match(viteConfig, /sync: false/);
    assert.match(viteConfig, /sidecar: false/);
    assert.match(viteConfig, /inspector: false/);
  });

  it('does not disable a pillar that was selected', () => {
    const { viteConfig } = run(['sync']);
    assert.doesNotMatch(viteConfig, /sync: false/);
    // the unselected ones are still turned off
    assert.match(viteConfig, /sidecar: false/);
    assert.match(viteConfig, /inspector: false/);
  });

  it('emits a bare blazefw() when every gated pillar is selected', () => {
    const { viteConfig } = run(['sync', 'sidecar', 'inspector']);
    assert.match(viteConfig, /blazefw\(\),/);
    assert.doesNotMatch(viteConfig, /blazefw\(\{/);
  });
});

describe('scaffold — package.json', () => {
  it('includes the build-time deps that make `vite dev` work', () => {
    const { pkg } = run([]);
    assert.ok(pkg.devDependencies['@vitejs/plugin-react'], 'missing @vitejs/plugin-react');
    assert.ok(pkg.devDependencies['@blazefw/compiler'], 'missing @blazefw/compiler');
    assert.ok(pkg.devDependencies['@blazefw/vite-plugin'], 'missing @blazefw/vite-plugin');
    assert.ok(pkg.dependencies['react'], 'missing react');
    assert.ok(pkg.dependencies['react-dom'], 'missing react-dom');
  });

  it('installs every @blazefw package its files import', () => {
    const { pkg, destDir } = run(['sync', 'sidecar', 'inspector', 'snapshot', 'a11y']);
    const imported = readdirSync(join(destDir, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.[jt]sx?$/.test(f))
      .flatMap((f) => [...readFileSync(join(destDir, 'src', f), 'utf8').matchAll(/from ['"](@blazefw\/[\w-]+)/g)])
      .map((m) => m[1]!);
    assert.ok(imported.includes('@blazefw/web'));
    for (const name of imported) assert.ok({ ...pkg.dependencies, ...pkg.devDependencies }[name], `${name} is imported but not installed`);
  });

  it('asks for versions that match the packages in this repository', () => {
    const { pkg } = run(['sync', 'sidecar', 'inspector', 'snapshot', 'a11y']);
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (!name.startsWith('@blazefw/')) continue;
      const manifest = new URL(`../../${name.replace('@blazefw/', '')}/package.json`, import.meta.url);
      const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
      // Before 1.0, ^0.2.0 means 0.2.x only.
      assert.equal(range.split('.').slice(0, 2).join('.'), `^${version.split('.').slice(0, 2).join('.')}`, name);
    }
  });

  it('prints one command to start the sync server, for inside the project', () => {
    const cli = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(cli, /sync-server\.js/);
    assert.match(FEATURE_TEMPLATES.sync().note, /\n  node src\/sync-server\.js$/);
  });

  it('does not offer renderers that have no template', () => {
    const cli = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(cli, /native|email/i);
  });

  it('merges feature dependencies and files', () => {
    const { pkg, read } = run(['sync']);
    assert.ok(pkg.dependencies['@blazefw/core']);
    assert.ok(pkg.dependencies['@blazefw/crdt']);
    assert.ok(pkg.dependencies['@blazefw/sync-server']);
    assert.doesNotThrow(() => read('src/sync-server.js'));
  });

  it('can type-check server code whatever pillars are chosen', () => {
    const { pkg, read } = run([]);
    assert.ok(pkg.devDependencies['@types/node']);
    assert.ok(JSON.parse(read('tsconfig.json')).compilerOptions.types.includes('node'));
  });

  it('points the sync demo at the sync server it ships', () => {
    const { viteConfig, read } = run(['sync']);
    const port = /port: (\d+)/.exec(read('src/sync-server.js'))?.[1];
    assert.ok(port && viteConfig.includes(`ws://localhost:${port}`));
    assert.doesNotMatch(run([]).viteConfig, /proxy/);
  });

  it('lets the sync server serve the page\'s own document and nothing else, to this computer', () => {
    const { appComponent, read } = run(['sync']);
    const server = read('src/sync-server.js');
    const [, collection, id] = /useSync\('([^']+)', '([^']+)'/.exec(appComponent)!;
    assert.ok(server.includes(`collection === '${collection}' && id === '${id}'`));
    assert.match(server, /throw new Refused/);
    assert.match(server, /host: process\.env\.HOST \?\? 'localhost'/);
    assert.doesNotMatch(server, /public: true/);
  });

  it('keeps documents in a file that neither git nor the dev server gives away', () => {
    const { viteConfig, appComponent, read } = run(['sync']);
    assert.match(read('src/sync-server.js'), /file: process\.env\.SYNC_FILE \?\? new URL\('\.\.\/data\/sync\.db', import\.meta\.url\)/);
    assert.equal(read('data/.gitignore'), '*\n!.gitignore\n');
    assert.match(viteConfig, /deny: \['\.env', [^\]]*'sync\.db\*'\]/);
    assert.match(appComponent, /\[doc, ping, status, saved\] = useSync/);
    assert.doesNotMatch(run([]).viteConfig, /deny/);
  });

  it('builds the server that answers the starter\'s server function, and can start it', () => {
    const { pkg, read, appComponent } = run([]);
    assert.match(appComponent, /export async function serverUptime\(\)[^}]*process\.uptime\(\)/);
    assert.match(pkg.scripts['build']!, /vite build && vite build --ssr$/);
    assert.equal(pkg.scripts['start'], 'node dist-server/server.js');
    assert.ok(pkg.dependencies['@blazefw/server'], 'the built server imports it');
    assert.match(read('.gitignore'), /^dist-server\/$/m);
  });

  it('gives a built app the address of the sync server, which its own server does not answer', () => {
    const { appComponent, read } = run(['sync']);
    const port = /port: (\d+)/.exec(read('src/sync-server.js'))?.[1];
    assert.match(appComponent, new RegExp(`import\\.meta\\.env\\.DEV \\? undefined : 'ws://localhost:${port}/sync'`));
    assert.match(appComponent, /useSync\('demo', 'welcome-doc', \{ serverUrl \}\)/);
    assert.doesNotMatch(run([]).appComponent, /serverUrl/);
  });

  it('merges feature scripts (a11y adds audit scripts)', () => {
    const { pkg } = run(['a11y']);
    assert.ok(pkg.scripts['a11y:audit']);
    assert.ok(pkg.scripts['a11y:audit:ci']);
  });
});

describe('scaffold — generated app', () => {
  it('has text you can read on its own background (WCAG AA, 4.5 to 1)', () => {
    const { appComponent, read } = run(['sync']);
    const html = read('index.html');
    const color = (name: string) => new RegExp(`--blazefw-${name}: (#\\w{6})`).exec(html)![1]!;
    const light = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const body = /body \{[^}]*[ ;]color: (#\w{6})/.exec(html)?.[1];
    assert.ok(body, 'body sets no text color, so text is black on a dark page');
    for (const behind of [color('background'), color('surface')])
      for (const text of [body, color('primary'), color('muted-fg')]) assert.ok(ratio(text, behind) >= 4.5, `${text} on ${behind}`);
    for (const name of ['primary', 'danger']) assert.ok(ratio(color(`${name}-fg`), color(name)) >= 4.5, name);
    assert.doesNotMatch(appComponent, /color="muted"/);
  });

  it('is branded BlazeFW (no legacy "ultimate"/"nexus" names)', () => {
    const { appComponent } = run(['sync']);
    assert.match(appComponent, /Powered by BlazeFW/);
    assert.doesNotMatch(appComponent, /render everywhere/i); // it renders for the web only
    assert.match(appComponent, /github\.com\/ChandanBose666\/BlazeFW/);
    assert.doesNotMatch(appComponent, /ultimate/i);
    assert.doesNotMatch(appComponent, /nexus/i);
  });

  it('writes the .gitignore without any stale "ultimate"/"nexus" entry', () => {
    const { read } = run([]);
    assert.doesNotMatch(read('.gitignore'), /ultimate/i);
    assert.doesNotMatch(read('.gitignore'), /nexus/i);
  });
});

describe('README', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

  it('only shows options the CLI has', () => {
    const cli = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    for (const [flag] of readme.matchAll(/(?<=create-blazefw[^\n]*\s)--[a-z-]+/g)) assert.ok(cli.includes(flag), flag);
    assert.doesNotMatch(readme, /Renderer target/);
  });

  it('lists the files that are really written', () => {
    const { destDir } = run(['sync', 'sidecar', 'inspector', 'snapshot', 'a11y']);
    const written = readdirSync(destDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort();
    const listed = [...readme.matchAll(/^[│ ]*[├└]── ([\w.-]+\.\w+|\.gitignore)\b/gm)].map((m) => m[1]!).sort();
    assert.deepEqual(listed, written);
  });
});

describe('mergePackageJson', () => {
  it('merges dependencies and scripts, lets scalar fields from b win', () => {
    const merged = mergePackageJson(
      { name: 'a', version: '1.0.0', dependencies: { x: '^1' }, scripts: { build: 'tsc' } },
      { name: 'b', dependencies: { y: '^2' }, scripts: { test: 'jest' } },
    );
    assert.equal(merged.name, 'b');
    assert.equal(merged.version, '1.0.0');
    assert.deepEqual(merged.dependencies, { x: '^1', y: '^2' });
    assert.deepEqual(merged.scripts, { build: 'tsc', test: 'jest' });
  });
});
