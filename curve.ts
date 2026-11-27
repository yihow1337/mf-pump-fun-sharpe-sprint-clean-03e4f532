// pump.fun bonding-curve arithmetic, in BigInt, as the program fills an order. The bot needs it to
// value a position (what closing it now would pay) and to size a buy, so every number it decides on
// matches what the fill will actually be.
//
// (vq, vt, rq, rt) are the virtual/real quote/token reserves. Fees are paid on top of the curve
// amount: a buy of S lamports puts S / (1 + feeBps) on the curve, a sell of t tokens pays out the
// curve amount minus the fees. Every division floors, like the program's.

import { BPS } from './protocol.ts';

export interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

/** protocol + creator fee, in bps. */
export interface FeeBps {
  protocol: bigint;
  creator: bigint;
}

export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** fee / creator_fee on a curve amount: ceil(amount * bps / 10000). */
export const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

/** Curve quote out for selling t tokens, before fees: floor(t * vq / (vt + t)). */
export const sellQuoteOut = (t: bigint, s: Reserves): bigint => (t * s.vq) / (s.vt + t);

/** What selling t tokens pays after both curve fees (negative is possible on dust). */
export function sellProceeds(t: bigint, s: Reserves, bps: FeeBps): bigint {
  if (t <= 0n) return 0n;
  let q = sellQuoteOut(t, s);
  if (q > s.rq) q = s.rq; // the fill is capped at the curve's real quote reserve
  return q - feeOf(q, bps.protocol) - feeOf(q, bps.creator);
}

/** Tokens out for an exact-in buy of `spend` lamports (curve fees included). */
export function buyTokens(spend: bigint, s: Reserves, bps: FeeBps): bigint {
  if (spend <= 0n) return 0n;
  const net0 = (spend * BPS) / (BPS + bps.protocol + bps.creator);
  const over = net0 + feeOf(net0, bps.protocol) + feeOf(net0, bps.creator) - spend;
  const q = over > 0n ? net0 - over : net0;
  if (q <= 1n) return 0n;
  const t = ((q - 1n) * s.vt) / (s.vq + q - 1n);
  return t > s.rt ? s.rt : t;
}

/** Spot price of one token in lamports, scaled by 1e18 so it compares without floating point. */
export const PRICE_SCALE = 1_000_000_000_000_000_000n;

export const spotPrice = (s: Reserves): bigint => (s.vt === 0n ? 0n : (s.vq * PRICE_SCALE) / s.vt);
