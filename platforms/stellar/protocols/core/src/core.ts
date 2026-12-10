import type { rpc as SorobanRpc } from "@stellar/stellar-sdk";
import {
  Address,
  FeeBumpTransaction,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type {
  AccountAddress,
  ChainsConfig,
  Contracts,
  Network,
  TxHash,
  VAA,
  WormholeCore,
  WormholeMessageId,
} from "@wormhole-foundation/sdk-connect";
import { UniversalAddress, createVAA, encoding, serialize } from "@wormhole-foundation/sdk-connect";
import { StellarPlatform, stellarNetworkPassphrase } from "@wormhole-foundation/sdk-stellar";
import type {
  StellarChains,
  StellarPlatformType,
  StellarUnsignedTransaction,
} from "@wormhole-foundation/sdk-stellar";

// A decoded `message_published` core event.
type PublishedMessage = {
  emitter: UniversalAddress;
  sequence: bigint;
  nonce: number;
  consistencyLevel: number;
  payload: Uint8Array;
};

// Soroban returns integers as `bigint` or `number` depending on their width, so
// callers cannot know which to expect. Convert through here rather than through
// a bare `BigInt(…)`/`Number(…)`, which would turn an unexpected shape (a
// `null` from an `Option`, a struct from a changed ABI) into `NaN` or a throw
// far from its cause.
function asBigInt(value: unknown, what: string): bigint {
  if (typeof value === "bigint" || typeof value === "number") return BigInt(value);
  throw new Error(`Expected an integer from ${what}, got: ${String(value)}`);
}

// The topics of a `message_published` event, as XDR, so that a string topic
// with the same text does not match.
const MESSAGE_TOPICS = ["wormhole", "message_published"].map((s) =>
  nativeToScVal(s, { type: "symbol" }).toXDR("base64"),
);

// The fields of a `message_published` event, each with its ScVal type.
const MESSAGE_FIELDS = {
  nonce: "scvU32",
  sequence: "scvU64",
  emitter_address: "scvBytes",
  payload: "scvBytes",
  consistency_level: "scvU32",
} satisfies Record<string, xdr.ScValType["name"]>;

/**
 * WormholeCore bindings for the Stellar (Soroban) core contract.
 *
 * Reads (`getMessageFee`, `getGuardianSetIndex`, `getGuardianSet`,
 * `verifyMessage`) run as read-only simulations and never yield a transaction
 * to sign. `parseTransaction`/`parseMessages` reobserve a published message by
 * decoding the core's `message_published` events for a transaction.
 *
 * Publishing is not available through this class — see {@link publishMessage}.
 */
export class StellarWormholeCore<N extends Network, C extends StellarChains>
  implements WormholeCore<N, C>
{
  readonly coreAddress: string;

  constructor(
    readonly network: N,
    readonly chain: C,
    readonly provider: SorobanRpc.Server,
    readonly contracts: Contracts,
  ) {
    if (!contracts.coreBridge) throw new Error(`CoreBridge address for chain ${chain} not found`);
    if (!StrKey.isValidContract(contracts.coreBridge))
      throw new Error(`coreBridge for chain ${chain} is not a contract id`);
    this.coreAddress = contracts.coreBridge;
  }

  /** Build an instance from an RPC connection, resolving the chain from its network passphrase. */
  static async fromRpc<N extends Network>(
    provider: SorobanRpc.Server,
    config: ChainsConfig<N, StellarPlatformType>,
  ): Promise<StellarWormholeCore<N, StellarChains>> {
    const [network, chain] = await StellarPlatform.chainFromRpc(provider);
    const conf = config[chain]!;
    if (conf.network !== network)
      throw new Error(`Network mismatch: ${conf.network} !== ${network}`);
    return new StellarWormholeCore(network as N, chain, provider, conf.contracts);
  }

  /** The fee, in stroops, the core charges to publish a message (0 when unset). */
  async getMessageFee(): Promise<bigint> {
    return asBigInt(await this.read("get_message_fee"), "get_message_fee");
  }

  /** Index of the guardian set currently allowed to sign VAAs. */
  async getGuardianSetIndex(): Promise<number> {
    return Number(
      asBigInt(await this.read("get_current_guardian_set_index"), "get_current_guardian_set_index"),
    );
  }

  /**
   * The guardian set at `index`, with its 20-byte keys hex-encoded.
   *
   * `expiry` is 0 while the set is still current, matching the other platforms:
   * the contract's `get_guardian_set_expiry` is an `Option<u64>` that is only
   * populated once the set has been superseded by a guardian set upgrade.
   */
  async getGuardianSet(index: number): Promise<WormholeCore.GuardianSet> {
    const arg = nativeToScVal(index, { type: "u32" });
    const [info, expiry] = await Promise.all([
      this.read("get_guardian_set", arg),
      this.read("get_guardian_set_expiry", arg),
    ]);
    // get_guardian_set returns GuardianSetInfo { keys: Vec<BytesN<20>>, creation_time: u64 }.
    const { keys } = info as { keys: Uint8Array[]; creation_time: bigint };
    if (!Array.isArray(keys)) throw new Error("Expected guardian keys from get_guardian_set");
    return {
      index,
      keys: keys.map((k) => encoding.hex.encode(k)),
      expiry: expiry == null ? 0n : asBigInt(expiry, "get_guardian_set_expiry"),
    };
  }

  /**
   * Not supported on Stellar.
   *
   * The core's `post_message` requires the emitter to be a *contract* address
   * (it rejects anything but an `AddressPayload::ContractIdHash` with
   * `InvalidEmitterAddress`), and a contract emitter can only satisfy
   * `require_auth()` from inside its own invocation frame. A transaction
   * sourced by an account therefore has no way to publish: messages are emitted
   * by an integrator contract calling the core, not by this SDK.
   */
  async *publishMessage(
    _sender: AccountAddress<C>,
    _message: string | Uint8Array,
    _nonce: number,
    _consistencyLevel: number,
  ): AsyncGenerator<StellarUnsignedTransaction<N, C>> {
    throw new Error(
      "Stellar messages must be published by an integrator contract calling the core's " +
        "post_message; the core rejects account emitters, so publishMessage is not available.",
    );
  }

  /**
   * Check a VAA against the core's guardian set.
   *
   * `verify_vaa` is read-only, so this simulates the call — which reverts on an
   * invalid VAA — and returns without yielding a transaction to sign.
   *
   * The check runs only when the generator is iterated, so drain it, for
   * example with `for await`. A pass means only that this RPC's simulation of
   * `verify_vaa` succeeded, so it is as trustworthy as the RPC. A contract
   * that consumes the VAA, such as an NTT transceiver, verifies it again on
   * chain.
   */
  async *verifyMessage(_sender: AccountAddress<C>, vaa: VAA): AsyncGenerator<never> {
    await this.read("verify_vaa", nativeToScVal(Buffer.from(serialize(vaa)), { type: "bytes" }));
  }

  /**
   * The message ids (chain/emitter/sequence) published by a transaction.
   *
   * Checks that the RPC serves this core's network and that the transaction it
   * returns hashes to `txid`, or, for a fee bump, that its inner transaction
   * does. The hash does not cover the result meta that holds the events, so
   * the messages are only as good as the RPC.
   */
  async parseTransaction(txid: TxHash): Promise<WormholeMessageId[]> {
    return (await this.parseEvents(txid)).map((m) => ({
      chain: this.chain,
      emitter: m.emitter,
      sequence: m.sequence,
    }));
  }

  /**
   * The messages published by a transaction, as unsigned (reobserved) VAAs,
   * after the checks that {@link parseTransaction} makes.
   */
  async parseMessages(txid: TxHash): Promise<VAA<"Uint8Array">[]> {
    return (await this.parseEvents(txid)).map((m) =>
      createVAA("Uint8Array", {
        emitterChain: this.chain,
        emitterAddress: m.emitter,
        sequence: m.sequence,
        guardianSet: 0,
        timestamp: 0,
        consistencyLevel: m.consistencyLevel,
        nonce: m.nonce,
        signatures: [],
        payload: m.payload,
      }),
    );
  }

  // Decode the core's `message_published` events from a transaction's result meta.
  private async parseEvents(txid: TxHash): Promise<PublishedMessage[]> {
    // A transaction hash covers the network, so an RPC of another network
    // would answer a misleading NOT_FOUND.
    const [served] = await StellarPlatform.chainFromRpc(this.provider);
    if (served !== this.network)
      throw new Error(`Stellar tx ${txid} is for ${this.network}, but the RPC serves ${served}`);

    const tx = await this.provider.getTransaction(txid);
    if (tx.status === "NOT_FOUND")
      throw new Error(
        `Stellar tx ${txid} not found yet, or older than this RPC's oldest ledger ${tx.oldestLedger}`,
      );
    if (tx.status !== "SUCCESS")
      throw new Error(`Stellar tx ${txid} did not succeed: ${tx.status}`);

    // The provider may use another copy of stellar-sdk, whose XDR classes
    // fail this copy's checks, so the envelope is parsed again from bytes.
    const envelope = TransactionBuilder.fromXDR(
      tx.envelopeXdr.toXDR("base64"),
      stellarNetworkPassphrase(this.network),
    );
    const inner = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope;
    // The RPC also finds a fee bump by its inner hash, which is the one the
    // platform tracks it by.
    const hash = envelope.hash().toString("hex");
    if (![hash, inner.hash().toString("hex")].includes(txid.toLowerCase()))
      throw new Error(`The RPC answered Stellar tx ${txid} with tx ${hash}`);

    // A Soroban transaction has one operation, and its result meta (v4 since
    // protocol 23) holds the contract events on that operation. Diagnostic
    // events are never read: they are not part of the transaction result, and
    // they include events from calls that failed.
    const events = tx.resultMetaXdr.v4().operations()[0]?.events() ?? [];

    // Keep only the events the guardian's Stellar watcher accepts. The event is
    // a contract event from the core with exactly the topics `wormhole` and
    // `message_published`, both symbols. Its data is a map of exactly the five
    // message fields, keyed by symbols, with a 32-byte emitter and a
    // consistency level of at most 255.
    const messages: PublishedMessage[] = [];
    for (const ev of events) {
      const id = ev.contractId();
      const contract = id && Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(id));
      if (ev.type().name !== "contract" || contract?.toString() !== this.coreAddress) continue;
      const body = ev.body().v0();
      const topics = body.topics();
      if (
        topics.length !== MESSAGE_TOPICS.length ||
        topics.some((t, i) => t.toXDR("base64") !== MESSAGE_TOPICS[i])
      )
        continue;

      // With every field present and of its type, five entries leave no room
      // for a duplicate or an extra field.
      const data = body.data();
      const entries = (data.switch().name === "scvMap" && data.map()) || [];
      if (entries.some((e) => e.key().switch().name !== "scvSymbol")) continue;
      const fields = new Map(entries.map((e) => [e.key().sym().toString(), e.val().switch().name]));
      if (
        entries.length !== Object.keys(MESSAGE_FIELDS).length ||
        Object.entries(MESSAGE_FIELDS).some(([name, type]) => fields.get(name) !== type)
      )
        continue;

      // The event wire carries the raw 32-byte contract id as the emitter (not
      // the keccak256 hash_address), surfaced here as a raw UniversalAddress.
      // consistency_level is a u32 on the wire; the core accepts 0 to 255, the
      // range of the VAA's one byte.
      const v = scValToNative(data) as {
        nonce: number | bigint;
        sequence: number | bigint;
        emitter_address: Uint8Array;
        payload: Uint8Array;
        consistency_level: number | bigint;
      };
      if (v.emitter_address.length !== 32 || v.consistency_level > 255) continue;
      messages.push({
        emitter: new UniversalAddress(v.emitter_address),
        sequence: asBigInt(v.sequence, "message_published.sequence"),
        nonce: Number(asBigInt(v.nonce, "message_published.nonce")),
        consistencyLevel: Number(
          asBigInt(v.consistency_level, "message_published.consistency_level"),
        ),
        payload: v.payload,
      });
    }
    return messages;
  }

  private read(method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    return StellarPlatform.simulateRead(
      this.provider,
      this.network,
      this.coreAddress,
      method,
      ...args,
    );
  }
}
