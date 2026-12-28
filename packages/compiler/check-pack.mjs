/**
 * Last step of `prepack`: refuses to pack a compiler that doesn't work. A stub
 * from build-stub.mjs, or a WASM build older than the source, would publish
 * without a word and break every install.
 */
import { compile } from './wasm.js';

const source = `
import pg from 'pg';
const pool = new pg.Pool('check-pack-secret');
export async function find(id: string) { return pool.query(id); }
export function App() { return <button onClick={() => find('1')}>Go</button>; }`;

const { client_js, functions_js, rpc } = await compile(source);
const problems = [
  client_js.includes('check-pack-secret') && 'server code reached the browser half',
  !client_js.includes('__blazefw_rpc(') && 'the browser half has no call to the server',
  !functions_js?.includes('check-pack-secret') && 'the server half is missing',
  rpc?.[0]?.params[0]?.check !== 'string' && 'arguments are not checked',
].filter(Boolean);

if (problems.length > 0) {
  console.error(`[blazefw/compiler] pkg-node is not a build of this source: ${problems.join('; ')}`);
  process.exit(1);
}
console.log('[blazefw/compiler] pkg-node works');
