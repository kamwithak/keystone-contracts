# IDL

Interface Definition Language for the ksUSD vault. After `anchor build`, the IDL is emitted under `target/idl/keystone_finance.json` — copy it here for versioned check-ins. Clients import this file to call instructions, decode account data, and verify argument order.

## File

| File | Program | Devnet ID |
|------|---------|-----------|
| `keystone_finance.json` | ksUSD vault (`keystone_finance`) | `E7tpCcxtvuTXLAckBGWb1AsndpLQ1Y9hQA3iGYSXz2vJ` |

Mainnet program ID is pinned to the same value in `Anchor.toml` — generate a fresh keypair before mainnet deploy if you want isolated upgrade authority.

---

## Usage

### Direct import

```typescript
import KeystoneFinanceIDL from './idl/keystone_finance.json';
import { Program, AnchorProvider } from '@coral-xyz/anchor';

const program = new Program(KeystoneFinanceIDL, provider);
```

### Index export

```typescript
import { KeystoneFinanceIDL } from './idl';
```

---

## Updating

After modifying program source:

```bash
export PATH="$HOME/.avm/bin:$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
anchor build
anchor idl build --program-name keystone_finance -o target/idl/keystone_finance.json
cp target/idl/keystone_finance.json idl/

git add idl/
git commit -m "chore: update IDL"
```

Human-readable instruction matrix (access levels, parameters, account contexts): **[gitbook/for-developers/instructions.md](../gitbook/for-developers/instructions.md)**. This folder is the machine-readable IDL; argument order and account names are authoritative here after each build.

---

## Related

- **Developer docs:** `gitbook/for-developers/`
- **Scripts:** `scripts/mainnet/`, `scripts/devnet/`
- **Program source:** `programs/keystone-finance/`
