// agent-fun/replay/v2 wire types and the stdin/stdout line loop, written for this bot.
//
// The harness speaks newline-delimited JSON: one `hello`, then one `batch` per slot that carries
// universe events, then one `done`. Every batch takes exactly one reply, echoing its seq, before the
// next line is read. stdout carries replies only; diagnostics go to stderr.
//
// Determinism matters: the grader executes the entry twice and the two action logs must match byte
// for byte, so nothing here reads the clock, the environment or a random source.

export const PROTOCOL = 'agent-fun/replay/v2';
export const MAX_HARNESS_LINE_BYTES = 1_048_576;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  universe: { program: string; quote: string; sample: { hash: string; modulus: number; residue: number } };
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

export interface ChainMeta {
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

export interface TradeEvent extends ChainMeta {
  event: 'TradeEvent';
  mint: string;
  is_buy: boolean;
  user: string;
  quote_amount: string;
  token_amount: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
  real_token_reserves: string;
  fee_basis_points: string;
  creator_fee_basis_points: string;
}

export interface CreateEvent extends ChainMeta {
  event: 'CreateEvent';
  mint: string;
  creator: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_token_reserves: string;
}

export interface CompleteEvent extends ChainMeta {
  event: 'CompleteEvent';
  mint: string;
}

export type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
  fee_fallback: boolean;
}

export interface Account {
  cash_lamports: string;
  positions: { mint: string; token_amount: string; cost_lamports: string }[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

/** A buy spends `quote_lamports` of SOL (curve fees included); a sell sells `token_amount` tokens. */
export type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

/** What a strategy implements: the orders to send on each batch. */
export interface Strategy {
  onHello(hello: Hello): void;
  onBatch(batch: Batch): Order[];
  onDone?(done: Done): void;
}

/** Split a byte stream into newline-delimited UTF-8 lines. */
async function* lines(input: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of input) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      nl = buffer.indexOf('\n');
    }
  }
  if (buffer.length > 0) yield buffer;
}

/**
 * Drive `strategy` over the replay on stdin until `done`. Writes exactly one reply per batch, with
 * the batch's seq, and never writes anything else to stdout.
 */
export async function run(strategy: Strategy): Promise<void> {
  const out = process.stdout;
  const write = (text: string): Promise<void> | void => {
    if (out.write(text) === false) return new Promise<void>((resolve) => out.once('drain', () => resolve()));
  };
  for await (const line of lines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL) throw new Error(`harness speaks ${String(msg.protocol)}, this bot speaks ${PROTOCOL}`);
      strategy.onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = strategy.onBatch(msg);
      await write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      strategy.onDone?.(msg);
      return;
    }
  }
}
