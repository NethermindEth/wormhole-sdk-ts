import type {
  Chain,
  ChainsConfig,
  Network,
  SignedTx,
  StaticPlatformMethods,
  TokenId,
  TxHash,
} from "@wormhole-foundation/sdk-connect";
import {
  PlatformContext,
  Wormhole,
  chainToPlatform,
  decimals as nativeDecimals,
  isNative,
  nativeChainIds,
  networkPlatformConfigs,
} from "@wormhole-foundation/sdk-connect";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  extractBaseAddress,
  rpc as SorobanRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { FeeBumpTransaction, Transaction } from "@stellar/stellar-sdk";
import { StellarAddress } from "./address.js";
import { StellarChain } from "./chain.js";
import { nativeSacId, stellarNetworkPassphrase } from "./constants.js";
import type { AnyStellarAddress, StellarChains, StellarPlatformType } from "./types.js";
import { _platform } from "./types.js";

// A throwaway source account for read-only simulations; it never signs or submits.
const READ_ONLY_SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

// Each RPC client's answer to getNetwork, kept for the client's life on the assumption that its
// endpoint keeps serving one network. A rejected answer is dropped so that the next call asks
// again.
const rpcNetworks = new WeakMap<SorobanRpc.Server, Promise<SorobanRpc.Api.GetNetworkResponse>>();

// How long sendAndConfirm polls after the send for a transaction with no time bound, and how much
// longer than MAX_BOUND_WAIT_MS for one with a bound, so the RPC can show a ledger that closes past
// the bound.
const OUTCOME_MARGIN_MS = 60_000;

// How long after the send sendAndConfirm waits for a transaction's time bound to pass. The local
// clock only times the wait, and ledger close times show the bound passing. A bound the network
// passes later, such as one more than five minutes away or one set by a clock running ahead of the
// network, ends in StellarTxOutcomeUnknownError.
const MAX_BOUND_WAIT_MS = 5 * 60_000;

// How long one RPC request may take. A client from getRpc cancels a request after this, however
// slowly its answer arrives, which bounds every call made on it, including calls from protocol
// bindings. withTimeout bounds the platform's own calls on a client an app built itself, whose
// requests the platform cannot cancel. stellar-sdk's RPC client ignores its own `timeout` option.
const RPC_CALL_TIMEOUT_MS = 30_000;

// Settles as `call` does, or rejects when `call` has not settled within RPC_CALL_TIMEOUT_MS.
function withTimeout<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`No RPC answer in ${RPC_CALL_TIMEOUT_MS} ms`)),
      RPC_CALL_TIMEOUT_MS,
    );
  });
  return Promise.race([call, stalled]).finally(() => clearTimeout(timer));
}

// Asks `rpc` for its network, or returns its answer from rpcNetworks.
function networkOf(rpc: SorobanRpc.Server): Promise<SorobanRpc.Api.GetNetworkResponse> {
  let answer = rpcNetworks.get(rpc);
  if (!answer) {
    answer = withTimeout(rpc.getNetwork());
    rpcNetworks.set(rpc, answer);
    answer.catch(() => rpcNetworks.delete(rpc));
  }
  return answer;
}

/**
 * Thrown when a submitted transaction may have landed or may still land, so it is reported
 * neither as succeeded nor as failed.
 *
 * Look the transaction up by its hash before building a replacement, or the replacement may pay
 * twice. `cause` holds the send's error answer, the first RPC error, or the RPC's answer with
 * another tx, if there was one.
 */
export class StellarTxOutcomeUnknownError extends Error {
  constructor(
    /** The transaction's hash; for a fee bump, its inner transaction's hash. */
    readonly hash: TxHash,
    /** The transaction's time bound, in Unix seconds; 0 when it has none. */
    readonly maxTime: number,
    options?: ErrorOptions,
  ) {
    super(`Stellar tx ${hash}: outcome unknown, time bound ${maxTime}`, options);
    this.name = "StellarTxOutcomeUnknownError";
  }
}

export class StellarPlatform<N extends Network>
  extends PlatformContext<N, StellarPlatformType>
  implements StaticPlatformMethods<StellarPlatformType, typeof StellarPlatform>
{
  static _platform = _platform;

  constructor(network: N, config?: ChainsConfig<N, StellarPlatformType>) {
    super(network, config ?? networkPlatformConfigs(network, StellarPlatform._platform));
  }

  /**
   * Creates an RPC client for `chain` that cancels any request after 30 seconds.
   *
   * A call made directly on the client rejects with axios's `ERR_CANCELED` error when it is
   * cancelled; the platform's own calls reject first with `No RPC answer in 30000 ms`. An app that
   * builds its own `rpc.Server` gets the same bound from a request interceptor on its `httpClient`
   * that sets an `AbortSignal.timeout`. stellar-sdk's `no-axios` build sets its own signal on each
   * request, so the interceptor has no effect there.
   */
  getRpc<C extends StellarChains>(chain: C): SorobanRpc.Server {
    const config = this.config[chain];
    if (!config) throw new Error("No configuration available for chain: " + chain);
    // Plain http is allowed only on Devnet, a local network; stellar-sdk refuses it elsewhere.
    const rpc = new SorobanRpc.Server(config.rpc, { allowHttp: this.network === "Devnet" });
    // axios's own `timeout` stops counting once the response headers arrive, so a slow body could
    // still hold the call; a signal is a deadline for the whole request.
    rpc.httpClient.interceptors.request.use((request) => ({
      signal: AbortSignal.timeout(RPC_CALL_TIMEOUT_MS),
      ...request,
    }));
    return rpc;
  }

  getChain<C extends StellarChains>(chain: C, rpc?: SorobanRpc.Server): StellarChain<N, C> {
    if (chain in this.config) return new StellarChain<N, C>(chain, this, rpc);
    throw new Error("No configuration available for chain: " + chain);
  }

  static isSupportedChain(chain: Chain): boolean {
    return chainToPlatform(chain) === StellarPlatform._platform;
  }

  static nativeTokenId<N extends Network, C extends StellarChains>(
    network: N,
    chain: C,
  ): TokenId<C> {
    if (!StellarPlatform.isSupportedChain(chain))
      throw new Error(`invalid chain for ${_platform}: ${chain}`);
    return Wormhole.tokenId(chain, nativeSacId(network));
  }

  static isNativeTokenId<N extends Network, C extends StellarChains>(
    network: N,
    chain: C,
    tokenId: TokenId,
  ): boolean {
    if (!StellarPlatform.isSupportedChain(chain)) return false;
    if (tokenId.chain !== chain) return false;
    return tokenId.address.toString() === nativeSacId(network);
  }

  static async getDecimals(
    network: Network,
    _chain: Chain,
    rpc: SorobanRpc.Server,
    token: AnyStellarAddress,
  ): Promise<number> {
    if (isNative(token)) return nativeDecimals.nativeDecimals(StellarPlatform._platform);
    const contractId = new StellarAddress(token).toString();
    const decimals = await StellarPlatform.simulateRead(rpc, network, contractId, "decimals");
    // SEP-41 returns a u32, and Wormhole carries decimals in one byte.
    if (typeof decimals !== "number" || decimals < 0 || decimals > 255)
      throw new Error(
        `Expected decimals from 0 to 255 from ${contractId}, got: ${String(decimals)}`,
      );
    return decimals;
  }

  static async getBalance(
    network: Network,
    _chain: Chain,
    rpc: SorobanRpc.Server,
    walletAddr: string,
    token: AnyStellarAddress,
  ): Promise<bigint | null> {
    const contractId = isNative(token)
      ? nativeSacId(network)
      : new StellarAddress(token).toString();
    const balance = await StellarPlatform.simulateRead(
      rpc,
      network,
      contractId,
      "balance",
      new Address(new StellarAddress(walletAddr).toString()).toScVal(),
    );
    if (typeof balance !== "bigint" || BigInt.asIntN(128, balance) !== balance)
      throw new Error(`Expected an i128 balance from ${contractId}, got: ${String(balance)}`);
    return balance;
  }

  static async getLatestBlock(rpc: SorobanRpc.Server): Promise<number> {
    const { sequence } = await withTimeout(rpc.getLatestLedger());
    return sequence;
  }

  // Stellar ledgers are final on close (SCP), so finalized == latest.
  static async getLatestFinalizedBlock(rpc: SorobanRpc.Server): Promise<number> {
    return StellarPlatform.getLatestBlock(rpc);
  }

  static async sendWait(
    _chain: Chain,
    rpc: SorobanRpc.Server,
    stxns: SignedTx[],
  ): Promise<TxHash[]> {
    const { passphrase } = await networkOf(rpc);
    const txhashes: TxHash[] = [];
    for (const stxn of stxns)
      txhashes.push(
        await StellarPlatform.sendAndConfirm(
          rpc,
          TransactionBuilder.fromXDR(stxn as string, passphrase),
        ),
      );
    return txhashes;
  }

  // Submit a signed transaction and wait for its result, returning the hash of the envelope
  // that landed. The tx is tracked by its locally computed hash; a fee bump by its inner tx's,
  // which stays the same when another fee bump of that tx lands instead.
  //
  // The tx is reported failed only when the RPC rejects it for good, it fails on chain, or its
  // time bound has passed while the source account's sequence is still below the tx's. Any
  // other ending throws StellarTxOutcomeUnknownError, because the tx may have landed or may
  // still land. A tx with no upper time bound can always still land, so it never reaches the
  // sequence rule, and nor does one whose bound passes after polling stops.
  static async sendAndConfirm(
    rpc: SorobanRpc.Server,
    tx: Transaction | FeeBumpTransaction,
  ): Promise<TxHash> {
    const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
    const hash = inner.hash().toString("hex");
    const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
    // The send's error answer or the first RPC error, kept for the expired and outcome-unknown
    // errors.
    let cause: unknown;
    const attempt = <T>(call: Promise<T>) =>
      withTimeout(call).catch((e: unknown) => {
        cause ??= e;
        return undefined;
      });
    // The rpc client may use another copy of stellar-sdk, whose XDR enums fail this copy's
    // identity checks, so the envelope is parsed again from its bytes. An envelope of another tx
    // means the RPC answered the wrong lookup, so it says nothing about this tx, landed or failed.
    const landedHash = (envelope: xdr.TransactionEnvelope) => {
      const landed = TransactionBuilder.fromXDR(envelope.toXDR("base64"), inner.networkPassphrase);
      const answered = landed.hash().toString("hex");
      const landedInner = "innerTransaction" in landed ? landed.innerTransaction : landed;
      if (landedInner.hash().toString("hex") !== hash)
        throw new StellarTxOutcomeUnknownError(hash, maxTime, {
          cause: new Error(`The RPC answered Stellar tx ${hash} with tx ${answered}`),
        });
      return answered;
    };

    const sent = await attempt(rpc.sendTransaction(tx));
    if (sent?.status === "ERROR") {
      // A failed fee bump is named by its inner tx's result code.
      const error = sent.errorResult;
      const outer = error?.result();
      const code = (
        outer?.switch().name === "txFeeBumpInnerFailed"
          ? outer.innerResultPair().result().result()
          : outer
      )?.switch().name;
      const detail = error ? ` ${code} (${error.toXDR("base64")})` : "";
      // These also answer a resend of a tx that already landed: txBAD_SEQ before its time
      // bound, txTOO_LATE after it, and txINSUFFICIENT_FEE when the queue is too full for its
      // fee or the resend is a fee bump too small to replace a queued tx. Checks made before
      // the sequence, such as a fee bump's fee source balance, can reject such a resend too, so
      // on any other error the tx is looked up once: a landed tx returns its hash, and the tx is
      // called failed only when the lookup answers that it is not found.
      const mayLand = code === "txBadSeq" || code === "txTooLate" || code === "txInsufficientFee";
      if (!mayLand) {
        const got = await attempt(rpc.getTransaction(hash));
        if (got?.status === "SUCCESS") return landedHash(got.envelopeXdr);
        if (got?.status === "NOT_FOUND")
          throw new Error(`Failed to send Stellar tx ${hash}: ${sent.status}${detail}`);
      }
      cause = new Error(`Send answered ${sent.status}${detail}`);
    }

    const account = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(extractBaseAddress(inner.source)).xdrPublicKey(),
      }),
    );
    // performance.now() keeps counting forward when the system clock is set back.
    const limit = performance.now() + (maxTime ? MAX_BOUND_WAIT_MS : 0) + OUTCOME_MARGIN_MS;
    // The first ledger seen closing past the time bound. Close times only grow, so no ledger
    // from this one on can include the tx.
    let boundLedger: number | undefined;
    do {
      const got = await attempt(rpc.getTransaction(hash));
      if (got?.status === "SUCCESS") return landedHash(got.envelopeXdr);
      if (got?.status === "FAILED") {
        landedHash(got.envelopeXdr);
        throw new Error(`Stellar tx ${hash} failed: ${got.status}`);
      }
      const closeTime = String(got?.latestLedgerCloseTime);
      if (got && maxTime && /^\d+$/.test(closeTime) && Number(closeTime) > maxTime)
        boundLedger ??= got.latestLedger;
      if (boundLedger !== undefined) {
        const read = await attempt(rpc.getLedgerEntries(account));
        // A replica behind boundLedger may not show the sequence the tx consumed.
        if (read && read.latestLedger >= boundLedger) {
          const seq = read.entries[0]?.val.account().seqNum().toString();
          if (seq !== undefined && BigInt(seq) < BigInt(inner.sequence))
            throw new Error(`Stellar tx ${hash} failed: expired at time bound ${maxTime}`, {
              cause,
            });
          throw new StellarTxOutcomeUnknownError(hash, maxTime, { cause });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    } while (performance.now() < limit);
    throw new StellarTxOutcomeUnknownError(hash, maxTime, { cause });
  }

  static chainFromChainId(chainId: string): [Network, StellarChains] {
    return nativeChainIds.platformNativeChainIdToNetworkChain(StellarPlatform._platform, chainId);
  }

  static async chainFromRpc(rpc: SorobanRpc.Server): Promise<[Network, StellarChains]> {
    const { passphrase } = await networkOf(rpc);
    return StellarPlatform.chainFromChainId(passphrase);
  }

  // Build and simulate a read-only contract call, returning its decoded result.
  static async simulateRead(
    rpc: SorobanRpc.Server,
    network: Network,
    contractId: string,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<unknown> {
    // stellar-base's Contract error shows its input, which may be a secret seed.
    if (!StrKey.isValidContract(contractId))
      throw new Error("Invalid contract id: expected a C contract StrKey");
    // A simulation does not check the passphrase, so an RPC on another network would answer.
    const [served] = await StellarPlatform.chainFromRpc(rpc);
    if (served !== network)
      throw new Error(`Read of ${method} is for ${network}, but the RPC serves ${served}`);
    const tx = new TransactionBuilder(new Account(READ_ONLY_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase: stellarNetworkPassphrase(network),
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await withTimeout(rpc.simulateTransaction(tx));
    if (SorobanRpc.Api.isSimulationError(sim))
      throw new Error(`Simulation failed for ${method}: ${sim.error}`);
    if (!sim.result) throw new Error(`Simulation of ${method} returned no result`);
    return scValToNative(sim.result.retval);
  }
}
