import { createHmac } from 'node:crypto';
import { useState, type FormEvent } from 'react';
import { signingKey } from './signing-key';

export async function signTicket(name: string) {
  const ticket = createHmac('sha256', signingKey).update(name);
  return { name, signature: ticket.digest('hex') };
}

export function Ticket() {
  const [name, setName] = useState('Ada');
  const [result, setResult] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    try {
      const ticket = await signTicket(name);
      setResult(`Signature for ${ticket.name}: ${ticket.signature}`);
    } catch {
      setResult('The server did not answer. Try again.');
    }
  }

  return (
    <form onSubmit={submit}>
      <label htmlFor="name">Name on the ticket</label>
      <input
        id="name"
        value={name}
        maxLength={40}
        onChange={(e) => setName(e.target.value)}
      />
      <button>Sign on the server</button>
      <output>{result}</output>
    </form>
  );
}
