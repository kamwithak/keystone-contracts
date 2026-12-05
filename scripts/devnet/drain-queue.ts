/**
 * Drain stale withdrawal requests from the FIFO queue head.
 * Walks from vault.queue_processed_id up to vault.queue_next_id - 1 and calls
 * process_withdrawal on each.
 */
import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { deriveVaultPDA, getNetworkConfig, loadWallet } from "../config";
import idl from "../../idl/keystone_finance.json";

async function main() {
  const cfg = getNetworkConfig("devnet");
  const wallet = loadWallet("devnet");
  const provider = new anchor.AnchorProvider(cfg.connection, new anchor.Wallet(wallet), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider);

  const programId = cfg.programIds.keystone;
  const [vaultPda] = deriveVaultPDA(programId);
  const vault: any = await (program.account as any).vault.fetch(vaultPda);

  const processed = BigInt(vault.queueProcessedThrough.toString());
  const next = BigInt(vault.queueNextId.toString());
  console.log(`Queue: processed=${processed}, next=${next}, pending=${next - processed}`);

  const vaultUsdcAta = getAssociatedTokenAddressSync(vault.usdcMint, vaultPda, true);

  for (let id = processed; id < next; id++) {
    const idBuf = Buffer.alloc(8);
    idBuf.writeBigUInt64LE(id);
    const [requestPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("withdrawal_request"), vaultPda.toBuffer(), idBuf],
      programId
    );
    const reqAccount: any = await (program.account as any).withdrawalRequest.fetch(requestPda);
    const userUsdcAta = getAssociatedTokenAddressSync(vault.usdcMint, reqAccount.user, false);

    console.log(`\nProcessing request_id=${id} (PDA ${requestPda.toBase58()}):`);
    console.log(`  user: ${reqAccount.user.toBase58()}`);
    console.log(`  usdc_owed: ${reqAccount.usdcOwed.toString()}`);

    const tx = await (program.methods as any)
      .processWithdrawal()
      .accountsStrict({
        vault: vaultPda,
        withdrawalRequest: requestPda,
        vaultUsdcAccount: vaultUsdcAta,
        userUsdcAccount: userUsdcAta,
        recipientForRent: wallet.publicKey,
        cranker: wallet.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc({ commitment: "confirmed" });
    console.log(`  ✓ tx=${tx}`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
