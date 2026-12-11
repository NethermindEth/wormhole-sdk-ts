import { Keypair, Transaction, extractBaseAddress, rpc as SorobanRpc } from "@stellar/stellar-sdk";
import type {
  Network,
  SignAndSendSigner,
  TxHash,
  UnsignedTransaction,
} from "@wormhole-foundation/sdk-connect";
import { stellarNetworkPassphrase } from "./constants.js";
import { StellarPlatform } from "./platform.js";
import type { StellarChains } from "./types.js";
import type { StellarUnsignedTransaction } from "./unsignedTransaction.js";

/** Options for a {@link StellarSigner}. */
export type StellarSignerOptions = {
  /**
   * The highest fee the signer signs, in stroops. It caps the whole fee, resource fee included.
   * Default: 50_000_000 (5 XLM).
   */
  maxFee?: bigint;
};

/**
 * Thrown by {@link StellarSigner.signAndSend} when one of its transactions fails or its outcome is
 * unknown, so the caller knows which earlier ones landed and does not send them again.
 *
 * `cause` is the send's own error, left as it was: test it, not this error, for
 * `StellarTxOutcomeUnknownError`, whose hash may still land. Transactions after the failed
 * one were not sent. A transaction the signer refuses throws before any is sent, so it is not
 * reported this way.
 */
export class StellarSignAndSendError extends Error {
  constructor(
    /** The hashes of the transactions that landed before it, in order; empty for the first. */
    readonly landed: TxHash[],
    cause: unknown,
  ) {
    super(
      `Stellar tx ${landed.length + 1} of the batch did not confirm, ${landed.length} landed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
    this.name = "StellarSignAndSendError";
  }
}

/**
 * Creates a signer that signs with `secretKey` and submits through `rpc`.
 *
 * The signer refuses a transaction labelled for another network than `rpc` serves, whose
 * transaction or operation source is another account, with no upper time bound or one more than
 * five minutes away, with a fee above `maxFee`, or that holds anything but one
 * `invokeHostFunction` operation. Sign a `restoreFootprint` or `extendFootprintTtl` transaction
 * with stellar-sdk directly. It checks, signs and sends its own copy of each transaction, so the
 * caller's transaction stays unsigned.
 */
export async function getStellarSigner(
  rpc: SorobanRpc.Server,
  secretKey: string,
  opts?: StellarSignerOptions,
): Promise<SignAndSendSigner<Network, StellarChains>> {
  const [, chain] = await StellarPlatform.chainFromRpc(rpc);
  return new StellarSigner(chain, rpc, Keypair.fromSecret(secretKey), opts);
}

export class StellarSigner<N extends Network, C extends StellarChains>
  implements SignAndSendSigner<N, C>
{
  readonly #keypair: Keypair;
  private _maxFee: bigint;

  constructor(
    private _chain: C,
    private _rpc: SorobanRpc.Server,
    keypair: Keypair,
    opts?: StellarSignerOptions,
  ) {
    this.#keypair = keypair;
    this._maxFee = opts?.maxFee ?? 50_000_000n;
  }

  chain(): C {
    return this._chain;
  }

  address(): string {
    return this.#keypair.publicKey();
  }

  /**
   * Returns the public key, which `JSON.stringify` prints for the signer. The keypair sits in a
   * private field, so neither JSON nor `util.inspect` shows the secret key.
   */
  toJSON(): string {
    return this.address();
  }

  async signAndSend(txs: UnsignedTransaction<N, C>[]): Promise<TxHash[]> {
    const [network] = await StellarPlatform.chainFromRpc(this._rpc);
    // Every transaction is checked before the first is signed, so a refused one never leaves the
    // call half sent. `Array.from` returns a plain array, whatever array type the caller passes.
    const transactions = Array.from(txs, (utx) => {
      const refuse = (reason: string): never => {
        throw new Error(`StellarSigner refused ${utx.description}: ${reason}`);
      };
      if (utx.chain !== this._chain) refuse(`chain ${utx.chain} is not ${this._chain}`);
      if (utx.network !== network) refuse(`network ${utx.network} is not the RPC's ${network}`);
      // Check and sign a copy decoded from the bytes for the RPC's network: the caller's object can
      // change after the checks, its getters need not match its bytes, and it never sees the
      // keypair. `String` keeps an envelope object from being reused, and `new Transaction`
      // refuses a fee bump.
      const transaction = new Transaction(
        String((utx as StellarUnsignedTransaction<N, C>).transaction.toXDR()),
        stellarNetworkPassphrase(network),
      );
      const source = extractBaseAddress(transaction.source);
      if (source !== this.address()) refuse(`source ${source} is not ${this.address()}`);
      // An operation's own source is the account its source-account auth entries authorize.
      const opSource = transaction.operations[0]?.source;
      if (opSource && extractBaseAddress(opSource) !== this.address())
        refuse(`operation source ${opSource} is not ${this.address()}`);
      const maxTime = Number(transaction.timeBounds?.maxTime);
      if (!maxTime) refuse("it has no upper time bound");
      // A later bound keeps the signed transaction valid for longer than sendAndConfirm waits
      // (MAX_BOUND_WAIT_MS in platform.ts).
      if (maxTime * 1000 > Date.now() + 5 * 60_000)
        refuse(`its time bound ${maxTime} is more than five minutes away`);
      const ops = transaction.operations.map((op) => op.type).join(", ");
      if (ops !== "invokeHostFunction") refuse(`operations ${ops} are not one invokeHostFunction`);
      if (BigInt(transaction.fee) > this._maxFee)
        refuse(`fee ${transaction.fee} is above maxFee (${this._maxFee})`);
      return transaction;
    });

    const txhashes: TxHash[] = [];
    for (const transaction of transactions) {
      // The signer signs only the envelope, which authorizes the source account's auth entries
      // and no other address's.
      transaction.sign(this.#keypair);
      try {
        txhashes.push(await StellarPlatform.sendAndConfirm(this._rpc, transaction));
      } catch (cause) {
        // Wrap rather than add the hashes to `cause`: an RPC error object can be shared between
        // calls, and the wrapper gives every send failure one shape, the first's included.
        throw new StellarSignAndSendError(txhashes, cause);
      }
    }
    return txhashes;
  }
}
