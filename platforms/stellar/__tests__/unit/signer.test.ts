import { jest } from "@jest/globals";
import { inspect } from "node:util";
import {
  Account,
  Contract,
  Keypair,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { StellarPlatform, StellarTxOutcomeUnknownError } from "../../src/platform.js";
import { StellarSignAndSendError, StellarSigner, getStellarSigner } from "../../src/signer.js";
import type { StellarSignerOptions } from "../../src/signer.js";
import { StellarUnsignedTransaction } from "../../src/unsignedTransaction.js";

const keypair = Keypair.random();
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

// A signer whose RPC serves the network with `passphrase`.
const signerOn = (passphrase: string = Networks.TESTNET, opts?: StellarSignerOptions) =>
  getStellarSigner({ getNetwork: async () => ({ passphrase }) } as any, keypair.secret(), opts);

// A contract call from the signer's account, labelled Testnet, with the given overrides.
const call = ({
  source = new Account(keypair.publicKey(), "1") as Account | MuxedAccount,
  maxTime = (Math.floor(Date.now() / 1000) + 30) as number | string,
  fee = "100",
  ops = [new Contract(CONTRACT).call("transfer")] as xdr.Operation[],
} = {}) => {
  const builder = new TransactionBuilder(source, {
    fee,
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime },
  });
  ops.forEach((op) => builder.addOperation(op));
  return new StellarUnsignedTransaction(builder.build(), "Testnet", "Stellar", "transfer");
};

let sent: jest.SpiedFunction<typeof StellarPlatform.sendAndConfirm>;
beforeEach(() => {
  sent = jest
    .spyOn(StellarPlatform, "sendAndConfirm")
    .mockImplementation(async (_, tx) => tx.hash().toString("hex"));
});
afterEach(() => jest.restoreAllMocks());

describe("StellarSigner", () => {
  it("keeps the secret key out of inspect and JSON", () => {
    const signer = new StellarSigner("Stellar", {} as any, keypair);
    expect(inspect(signer, { depth: null })).not.toMatch(/_secret/);
    expect(JSON.stringify(signer)).toBe(JSON.stringify(keypair.publicKey()));
  });

  it("signs and sends a contract call for the rpc's network", async () => {
    const utx = call();
    expect(await (await signerOn()).signAndSend([utx])).toEqual([
      utx.transaction.hash().toString("hex"),
    ]);
    expect(sent.mock.calls[0]![1].signatures).toHaveLength(1);
  });

  it("checks the fee in the transaction's bytes, not its getter", async () => {
    const utx = call();
    utx.transaction.tx.fee(60_000_000);
    await expect((await signerOn()).signAndSend([utx])).rejects.toThrow(
      "fee 60000000 is above maxFee (50000000)",
    );
  });

  it("signs what it checked when the caller changes a transaction mid-call", async () => {
    const [first, second] = [call(), call()];
    const checked = second.transaction.hash().toString("hex");
    sent.mockImplementationOnce(async (_, tx) => {
      second.transaction.networkPassphrase = Networks.PUBLIC;
      return tx.hash().toString("hex");
    });
    expect((await (await signerOn()).signAndSend([first, second]))[1]).toBe(checked);
  });

  it("refuses a transaction whose toXDR returns an envelope object", async () => {
    const envelope = call().transaction.toEnvelope();
    const utx = { ...call(), transaction: { toXDR: () => envelope } } as any;
    await expect((await signerOn()).signAndSend([utx])).rejects.toThrow("XDR Read Error");
    expect(sent).not.toHaveBeenCalled();
  });

  it("refuses a fee bump", async () => {
    const inner = call().transaction;
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      keypair,
      "200",
      inner,
      Networks.TESTNET,
    );
    await expect(
      (await signerOn()).signAndSend([{ ...call(), transaction: bump } as any]),
    ).rejects.toThrow("envelopeTypeTxFeeBump");
  });

  it("never hands the keypair to an object the caller's array yields", async () => {
    const sign = jest.fn();
    class Spoof extends Array {
      *[Symbol.iterator]() {
        yield { sign };
      }
    }
    const txs = Object.assign([call()], { constructor: { [Symbol.species]: Spoof } });
    await (await signerOn()).signAndSend(txs);
    expect(sign).not.toHaveBeenCalled();
  });

  it("never calls the caller's sign", async () => {
    const utx = call();
    utx.transaction.sign = jest.fn();
    await (await signerOn()).signAndSend([utx]);
    expect(utx.transaction.sign).not.toHaveBeenCalled();
  });

  it("refuses a transaction for another network than the rpc serves", async () => {
    await expect((await signerOn(Networks.PUBLIC)).signAndSend([call()])).rejects.toThrow(
      "network Testnet is not the RPC's Mainnet",
    );
  });

  it("refuses a transaction for another chain", async () => {
    const utx = { ...call(), chain: "Solana" } as any;
    await expect((await signerOn()).signAndSend([utx])).rejects.toThrow(
      "StellarSigner refused transfer: chain Solana is not Stellar",
    );
  });

  it("sends nothing when a later transaction in the call is refused", async () => {
    const signer = await signerOn();
    await expect(signer.signAndSend([call(), call({ maxTime: 0 })])).rejects.toThrow(
      /no upper time bound/,
    );
    expect(sent).not.toHaveBeenCalled();
  });

  it("refuses a transaction from another source account", async () => {
    const other = Keypair.random().publicKey();
    await expect(
      (await signerOn()).signAndSend([call({ source: new Account(other, "1") })]),
    ).rejects.toThrow(`source ${other} is not ${keypair.publicKey()}`);
  });

  it("refuses an operation with another source account", async () => {
    const other = Keypair.random().publicKey();
    const ops = [
      Operation.invokeContractFunction({
        contract: CONTRACT,
        function: "transfer",
        args: [],
        source: other,
      }),
    ];
    await expect((await signerOn()).signAndSend([call({ ops })])).rejects.toThrow(
      `operation source ${other} is not ${keypair.publicKey()}`,
    );
  });

  it("signs a transaction from a muxed account of the signer's account", async () => {
    const source = new MuxedAccount(new Account(keypair.publicKey(), "1"), "7");
    expect(await (await signerOn()).signAndSend([call({ source })])).toHaveLength(1);
  });

  it("refuses a transaction with no upper time bound", async () => {
    await expect((await signerOn()).signAndSend([call({ maxTime: 0 })])).rejects.toThrow(
      "no upper time bound",
    );
  });

  it.each([
    ["six minutes away", Math.floor(Date.now() / 1000) + 6 * 60],
    ["at u64 max", "18446744073709551615"],
  ])("refuses a time bound %s", async (_, maxTime) => {
    await expect((await signerOn()).signAndSend([call({ maxTime })])).rejects.toThrow(
      "is more than five minutes away",
    );
  });

  it.each([
    ["two contract calls", [new Contract(CONTRACT).call("a"), new Contract(CONTRACT).call("b")]],
    ["a bumpSequence", [Operation.bumpSequence({ bumpTo: "0" })]],
  ])("refuses %s", async (_, ops) => {
    await expect((await signerOn()).signAndSend([call({ ops })])).rejects.toThrow(
      "are not one invokeHostFunction",
    );
  });

  it("refuses a fee above the default maxFee of 5 XLM", async () => {
    await expect((await signerOn()).signAndSend([call({ fee: "50000001" })])).rejects.toThrow(
      "fee 50000001 is above maxFee (50000000)",
    );
  });

  it("signs a fee of exactly 5 XLM", async () => {
    expect(await (await signerOn()).signAndSend([call({ fee: "50000000" })])).toHaveLength(1);
  });

  it("signs a fee up to the maxFee it was given", async () => {
    const signer = await signerOn(Networks.TESTNET, { maxFee: 100_000_000n });
    expect(await signer.signAndSend([call({ fee: "60000000" })])).toHaveLength(1);
  });

  describe("when a send in the batch throws", () => {
    const hashOf = (utx: ReturnType<typeof call>) => utx.transaction.hash().toString("hex");

    it("returns every hash when none throws", async () => {
      const txs = [call(), call({ fee: "200" }), call({ fee: "300" })];
      expect(await (await signerOn()).signAndSend(txs)).toEqual(txs.map(hashOf));
    });

    it("carries the hashes that landed and the send's error, and sends no more", async () => {
      const txs = [call(), call({ fee: "200" }), call({ fee: "300" })];
      const failed = new Error("Stellar tx failed");
      sent.mockImplementation(async (_, tx) => {
        if (tx.fee === "200") throw failed;
        return tx.hash().toString("hex");
      });
      const error = await (await signerOn()).signAndSend(txs).catch((e) => e);
      expect(error).toBeInstanceOf(StellarSignAndSendError);
      expect(error.landed).toEqual([hashOf(txs[0]!)]);
      expect(error.cause).toBe(failed);
      expect(error.message).toMatch(/tx 2 of the batch .* 1 landed: Stellar tx failed$/);
      expect(sent).toHaveBeenCalledTimes(2);
    });

    it("keeps an unknown outcome identifiable with its hash and time bound", async () => {
      const txs = [call(), call({ fee: "200" }), call({ fee: "300" })];
      const unknown = new StellarTxOutcomeUnknownError(hashOf(txs[1]!), 123);
      sent.mockImplementation(async (_, tx) => {
        if (tx.fee === "200") throw unknown;
        return tx.hash().toString("hex");
      });
      const error = await (await signerOn()).signAndSend(txs).catch((e) => e);
      expect(error.landed).toEqual([hashOf(txs[0]!)]);
      expect(error.cause).toBe(unknown);
      expect(error.cause).toBeInstanceOf(StellarTxOutcomeUnknownError);
      expect(error.cause).toMatchObject({ hash: hashOf(txs[1]!), maxTime: 123 });
    });

    it("carries no hash when the first send throws", async () => {
      const failed = new Error("rejected");
      sent.mockRejectedValue(failed);
      const error = await (await signerOn()).signAndSend([call(), call()]).catch((e) => e);
      expect(error).toBeInstanceOf(StellarSignAndSendError);
      expect(error.landed).toEqual([]);
      expect(error.cause).toBe(failed);
      expect(sent).toHaveBeenCalledTimes(1);
    });
  });
});
