/**
 * IDL exports for the Keystone Finance ksUSD vault program.
 *
 * @example
 * ```typescript
 * import { KeystoneFinanceIDL } from '@/idl';
 * import { Program, AnchorProvider } from '@coral-xyz/anchor';
 *
 * const program = new Program(KeystoneFinanceIDL, provider);
 * ```
 */

import KeystoneFinanceIDL from './keystone_finance.json';

export { KeystoneFinanceIDL };

export default {
  keystoneFinance: KeystoneFinanceIDL,
};
