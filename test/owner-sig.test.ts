import { getAddress, hashTypedData, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api/errors.js";
import { erc1271CallGas, ERC1271_GAS, verifyOwnerSig } from "../src/chain/owner-sig.js";
import { cancelTypedData } from "../src/orders.js";
import {
  bareRevert,
  refusedCall,
  stubChain,
  testConfig,
  unreachableEndpoint,
  type StubOptions,
} from "./support/stub-chain.js";

/**
 * `verifyOwnerSig` against `SigCheck.isValid`, branch by branch: the key path, the
 * ERC-1271 path, and the reads failing.
 */

const config = testConfig();
const { chainId, jobRegistry } = config.addresses;
const OWNER = privateKeyToAccount(`0x${"66".repeat(32)}`);
const OTHER = privateKeyToAccount(`0x${"77".repeat(32)}`);
const WALLET = getAddress("0x000000000000000000000000000000000000c0de");
const FLOOR = 500n;
const MAGIC = "0x1626ba7e" as const;

const typed = cancelTypedData(chainId, jobRegistry, `0x${"0a".repeat(32)}`, 1_800_000_000n);

/** A stub chain at floor {@link FLOOR}, with {@link WALLET} carrying code. */
function chainFor(options: StubOptions = {}) {
  const stub = stubChain(config, { code: { [WALLET.toLowerCase()]: "0x6080" }, ...options });
  stub.chain.saw(FLOOR);
  return stub;
}

const walletAnswers = (answer: (args: readonly unknown[]) => unknown) => ({ views: { isValidSignature: answer } });

async function refusal(run: Promise<unknown>): Promise<ApiError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("accepted");
}

describe("verifyOwnerSig — an owner with no code", () => {
  it("accepts the owner's own 65-byte signature and reads nothing but its code", async () => {
    const stub = chainFor();
    const sig = await OWNER.signTypedData(typed);
    expect(await verifyOwnerSig(stub.chain, OWNER.address, typed, sig)).toBe(true);
    expect(stub.requests.map((r) => r.method)).toEqual(["eth_getCode"]);
    // Pinned at the floor.
    expect((stub.requests[0]!.params as unknown[])[1]).toBe(`0x${FLOOR.toString(16)}`);
  });

  it("refuses another key's signature", async () => {
    const stub = chainFor();
    expect(await verifyOwnerSig(stub.chain, OWNER.address, typed, await OTHER.signTypedData(typed))).toBe(false);
  });

  it("refuses v of 0 or 1, as the ecrecover precompile does", async () => {
    const stub = chainFor();
    const sig = await OWNER.signTypedData(typed);
    const parity = Number.parseInt(sig.slice(130), 16) - 27;
    const raw = `${sig.slice(0, 130)}${parity.toString(16).padStart(2, "0")}` as Hex;
    expect(await verifyOwnerSig(stub.chain, OWNER.address, typed, raw)).toBe(false);
  });

  it("answers wallet_not_deployed for any other length, with no eth_call", async () => {
    for (const sig of ["0x", `0x${"ab".repeat(64)}`, `0x${"ab".repeat(300)}`] as Hex[]) {
      const stub = chainFor();
      const error = await refusal(verifyOwnerSig(stub.chain, OWNER.address, typed, sig));
      expect(error.status).toBe(409);
      expect(error.code).toBe("wallet_not_deployed");
      expect(error.param).toBe("owner");
      expect(stub.requests.filter((r) => r.method === "eth_call")).toEqual([]);
    }
  });

  it("reads one owner's code once per floor block", async () => {
    const stub = chainFor();
    const sig = await OWNER.signTypedData(typed);
    await Promise.all([1, 2, 3].map(() => verifyOwnerSig(stub.chain, OWNER.address, typed, sig)));
    expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(1);
    stub.chain.saw(FLOOR + 1n);
    await verifyOwnerSig(stub.chain, OWNER.address, typed, sig);
    expect(stub.requests.filter((r) => r.method === "eth_getCode")).toHaveLength(2);
  });

  it("answers a failed code read 503, retryably, never a refusal", async () => {
    const stub = chainFor({ codeError: unreachableEndpoint });
    const error = await refusal(verifyOwnerSig(stub.chain, OWNER.address, typed, await OWNER.signTypedData(typed)));
    expect(error.status).toBe(503);
  });
});

describe("verifyOwnerSig — an owner with code", () => {
  const LONG_SIG = `0x${"cd".repeat(900)}` as Hex;

  it("accepts the magic, asking the wallet as the JobRegistry would, at the floor, with SigCheck's gas", async () => {
    const seen: unknown[][] = [];
    const stub = chainFor(walletAnswers((args) => (seen.push([...args]), MAGIC)));
    expect(await verifyOwnerSig(stub.chain, WALLET, typed, LONG_SIG)).toBe(true);

    expect(seen).toEqual([[hashTypedData(typed), LONG_SIG]]);
    const call = stub.requests.find((r) => r.method === "eth_call")!;
    const [tx, block] = call.params as [{ from: string; to: string; gas: Hex; data: Hex }, Hex];
    expect(tx.to.toLowerCase()).toBe(WALLET.toLowerCase());
    expect(tx.from.toLowerCase()).toBe(jobRegistry.toLowerCase());
    expect(BigInt(tx.gas)).toBe(erc1271CallGas(tx.data));
    expect(block).toBe(`0x${FLOOR.toString(16)}`);
  });

  it("takes a 65-byte signature down the ERC-1271 path too, as the chain does", async () => {
    const stub = chainFor(walletAnswers(() => MAGIC));
    expect(await verifyOwnerSig(stub.chain, WALLET, typed, await OWNER.signTypedData(typed))).toBe(true);
    expect(stub.requests.filter((r) => r.method === "eth_call")).toHaveLength(1);
  });

  it("refuses any other answer", async () => {
    const stub = chainFor(walletAnswers(() => "0xffffffff"));
    expect(await verifyOwnerSig(stub.chain, WALLET, typed, LONG_SIG)).toBe(false);
  });

  it("refuses a revert and an out-of-gas halt — the staticcall's false — rather than answering 503", async () => {
    for (const fault of [bareRevert(), refusedCall("out of gas")]) {
      const stub = chainFor(walletAnswers(() => {
        throw fault;
      }));
      expect(await verifyOwnerSig(stub.chain, WALLET, typed, LONG_SIG)).toBe(false);
    }
  });

  it("answers an endpoint that does not answer 503, retryably", async () => {
    for (const fault of [unreachableEndpoint, () => refusedCall("internal error", -32603)]) {
      const stub = chainFor({ ...walletAnswers(() => MAGIC), callError: fault });
      const error = await refusal(verifyOwnerSig(stub.chain, WALLET, typed, LONG_SIG));
      expect(error.status).toBe(503);
    }
  });
});

describe("erc1271CallGas", () => {
  it("leaves the wallet exactly ERC1271_GAS after the call's intrinsic cost", () => {
    const data = `0x1626ba7e${"00".repeat(32)}${"11".repeat(100)}` as Hex;
    const bytes = hexToBytes(data);
    const zeros = BigInt(bytes.filter((b) => b === 0).length);
    const intrinsic = 21_000n + 4n * zeros + 16n * (BigInt(bytes.length) - zeros);
    expect(erc1271CallGas(data) - intrinsic).toBe(ERC1271_GAS);
  });
});
