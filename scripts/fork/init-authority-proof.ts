import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, createMint, getAssociatedTokenAddress } from "@solana/spl-token";
import { readFileSync } from "fs";
import { deriveProgramData } from "../lib/vault.js";

const RPC = "http://127.0.0.1:8999";
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const authority = kp("scripts/fork/admin.json");
  const stranger = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(stranger.publicKey, 100e9), "confirmed");

  const idl = JSON.parse(readFileSync("idl/keystone_finance.json", "utf8"));
  const usdcMint = await createMint(conn, authority, authority.publicKey, null, 6);
  const jitoMint = await createMint(conn, authority, authority.publicKey, null, 9);

  const params = {
    liquidityBufferBps: 1000, instantBufferBps: 200, fundingThresholdNormalBps: 0,
    perfFeeBps: 2000, minDwellSeconds: 43200, maxSwapSlippageBps: 50,
    emergencyCloseDdBps: 500, depositCapUsdc: new BN(500_000_000_000),
    minRequestShares: new BN(0), maxPendingQueueUsdc: new BN(0),
    maxNavChangeBpsPerHour: 1000, fundingMaxStalenessSeconds: 21600,
    consecutiveDdSettlesRequired: 2, lstDepegBps: 500, minMarginBps: 900, hurdleAprBps: 350,
    authorizedKeeper: authority.publicKey,
  };

  const attempt = async (signer: Keypair, label: string) => {
    const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(signer), { commitment: "confirmed" });
    const program = new anchor.Program(idl, provider);
    const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program.programId);
    const ksusdMint = Keypair.generate();
    const vaultUsdcAta = await getAssociatedTokenAddress(usdcMint, vaultPda, true);
    try {
      await (program.methods as any).initialize(params).accounts({
        vault: vaultPda, ksusdMint: ksusdMint.publicKey, usdcMint, jitosolMint: jitoMint,
        vaultUsdcAccount: vaultUsdcAta,
        admin: signer.publicKey,
        programData: deriveProgramData(program.programId),
        tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId, rent: SYSVAR_RENT_PUBKEY,
      }).signers([ksusdMint]).rpc();
      console.log(`  ${label}: SUCCEEDED`);
      return "SUCCEEDED";
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const m = msg.match(/Error Code: (\w+)/);
      const code = m ? m[1] : msg.slice(0, 90);
      console.log(`  ${label}: REJECTED — ${code}`);
      return code;
    }
  };

  console.log("\n  Can the vault still be seized between deploy and init?\n");
  const a = await attempt(stranger, "stranger front-running init ");
  const b = await attempt(authority, "the real upgrade authority  ");

  // The DIFFERENTIAL is the proof, not either result alone.
  //
  // The stranger must fail on Unauthorized specifically -- failing for some
  // other reason would pass this test while leaving the race wide open.
  //
  // The authority is expected to fail too, on InvalidMint: this runs against a
  // bare validator with throwaway mints, and the program pins the mainnet USDC
  // and jitoSOL addresses. That check lives in the HANDLER BODY, which Anchor
  // reaches only after every account constraint has passed -- so getting there
  // is itself proof that the upgrade-authority gate was cleared.
  const ok = a === "Unauthorized" && b === "InvalidMint";
  console.log(
    ok
      ? "\n  PASS — the stranger is stopped at the authority gate, and the\n" +
        "         authority passes it (InvalidMint is the pinned-mint check,\n" +
        "         which only runs once account constraints are satisfied).\n"
      : `\n  FAIL — expected stranger=Unauthorized authority=InvalidMint, got ${a}/${b}\n`,
  );
  process.exit(ok ? 0 : 1);
})();
