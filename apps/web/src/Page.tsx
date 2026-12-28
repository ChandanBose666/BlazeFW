import type { ReactNode } from 'react';
import panels from 'virtual:split-panels';
import { Ticket } from './Ticket.blazefw';

const REPO = 'https://github.com/ChandanBose666/BlazeFW';

function Panel({ side, title, note, children }: { side: 'file' | 'server' | 'browser'; title: string; note: ReactNode; children: ReactNode }) {
  return (
    <section className={`panel ${side}`} aria-labelledby={`${side}-title`}>
      <h2 id={`${side}-title`}>{title}</h2>
      <p>{note}</p>
      {/* Long lines scroll, so the keyboard has to be able to get here. */}
      <pre tabIndex={0} role="region" aria-label={`Code: ${title}`}>{children}</pre>
    </section>
  );
}

export function Page() {
  return (
    <main>
      <header>
        <p className="name">BlazeFW</p>
        <h1>One file, split by the compiler</h1>
        <p className="lead">
          <code>Ticket.blazefw.tsx</code> holds a server function and a React component. Nothing in it says which is
          which. The compiler looks at what each part uses, and only the <b className="browser">browser’s half</b> is
          sent to you. The <b className="server">server’s half</b> stays behind.
        </p>
      </header>

      <div className="split">
        <Panel side="file" title="The file" note="As it was written. The labels are added by this page.">
          {panels.source.map(({ side, code }, i) => (
            <span key={i} className={`part ${side}`}>
              <span className="tag">{side}</span>
              <code>{code}</code>
            </span>
          ))}
        </Panel>
        <Panel side="server" title="Stays on the server" note="It uses Node’s crypto module and a key that only the server has.">
          <code>{panels.server}</code>
        </Panel>
        <Panel side="browser" title="Goes to your browser" note="The component, with a call where the server function was.">
          {panels.browser.map(({ call, code }, i) => (
            <span key={i} className={call ? 'part server' : 'part'}>
              {call && <span className="tag">a call to the server</span>}
              <code>{code}</code>
            </span>
          ))}
        </Panel>
      </div>
      <p className="proof">
        Both halves are the compiler’s own output, made while this page was built. The build stops if they differ from
        what the browser and the server got.
      </p>

      <section className="run" aria-labelledby="run-title">
        <h2 id="run-title">Run it</h2>
        <p>This form is the component from the file. The button calls the function, which signs the name with the server’s key.</p>
        <Ticket />
      </section>

      <div className="notes">
        <section aria-labelledby="check-title">
          <h2 id="check-title">Check it yourself</h2>
          <ol>
            <li>Open your browser’s developer tools, choose Network and reload the page.</li>
            <li>
              Open the file whose name starts with <code>Ticket.blazefw</code>. It is all your browser got of the
              component’s file.
            </li>
            <li>
              Copy the key from <a href={`${REPO}/blob/main/apps/web/src/signing-key.ts`}>signing-key.ts</a> and search
              every response for it. None has it. The key is made up and protects nothing.
            </li>
            <li>Press the button above. One request leaves with the name, and the signature comes back.</li>
          </ol>
          <p>
            The server’s code does appear in one download, <code>panels</code>, because that file holds the text of the
            boxes above.
          </p>
        </section>
        <section aria-labelledby="limits-title">
          <h2 id="limits-title">What the compiler doesn’t catch</h2>
          <ul>
            <li>
              A secret typed into a file that shows no sign of being server code goes to the browser. Read secrets from{' '}
              <code>process.env</code>, or name the file <code>*.server.ts</code>.
            </li>
            <li>A function that uses nothing from the server goes to the browser, even if you would rather keep it private.</li>
            <li>So does the text of an exported function that only calls another exported server function.</li>
            <li>
              Every server function has a public address, this one too. A file called <code>blazefw.server.ts</code>{' '}
              decides who may call them.
            </li>
          </ul>
          <p>
            <a href={`${REPO}#pillar-1--fluid-execution-slicing-complete-rpc-bridge-in-phase-15`}>The README</a> has the details.
          </p>
        </section>
      </div>

      <footer>
        <p>
          Built with <code>@blazefw/compiler</code> {panels.version} from npm. Start your own with{' '}
          <code>npx create-blazefw my-app</code>, or read <a href={REPO}>the source</a>.
        </p>
      </footer>
    </main>
  );
}
