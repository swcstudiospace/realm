// Binding-receipt issuance for the public MCP gateway (FAB-16). The credential handed to a bot is the
// published contract's Ed25519-signed binding receipt, scoped to one workspace and one session; the gateway
// never hands out the daemon's admin token or any raw daemon credential. The signing key, the session's
// binding instance and the issuance register arrive through the injected authority (production:
// receiptAuthorityOver in src/cli/receipt-authority.ts; tests: a fake), so the gateway never reads a key file.

import {
  bindingCheckIdsFor,
  issueBindingReceipt,
  type BindingInstance,
  type BindingReceipt,
  type ReceiptSigner,
} from "../core/binding-receipt.js";
import type { ErrorCode } from "../core/errors.js";

// The short lifetime a gateway receipt carries by default. The contract's own bounds (30 to 3600 seconds) are
// enforced by issueBindingReceipt; a gateway receipt is meant for one connection, so it stays far below the max.
export const GATEWAY_RECEIPT_DEFAULT_TTL_SECONDS = 300;

// The host id a gateway receipt names. bindingCheckIdsFor returns the MCP-host check pair for any host other
// than muse-ssh, which is the binding a gateway connection evaluates: the session is active and attached.
const GATEWAY_RECEIPT_HOST = "mcp-gateway";

// The receipt authority the gateway needs: the signer of the daemon's anchor keypair (never the admin token), the
// session's current binding instance, and the issuer's own issuance register. ReceiptAuthoritySource satisfies it.
export interface GatewayReceiptAuthority {
  signer(): ReceiptSigner | undefined;
  instanceOf(sessionId: string): BindingInstance | undefined;
  recordIssuance?(receipt: BindingReceipt): void;
}

export type GatewayReceiptIssue =
  | { readonly ok: true; readonly receipt: BindingReceipt }
  | { readonly ok: false; readonly code: ErrorCode };

export interface GatewayReceiptRequest {
  readonly workspace: string;
  readonly sessionId: string;
  readonly authority: GatewayReceiptAuthority;
  readonly issuedAt: Date;
  readonly ttlSeconds?: number;
}

// Issues one scoped receipt or refuses with a catalogue code. A violation of the contract's issuance invariants
// (no signer, no live binding instance, an unrecordable issuance, a malformed binding) issues nothing.
export function issueGatewayReceipt(request: GatewayReceiptRequest): GatewayReceiptIssue {
  const signer = request.authority.signer();
  if (signer === undefined) {
    return { ok: false, code: "POLICY_DENIED" };
  }
  const instance = request.authority.instanceOf(request.sessionId);
  if (instance === undefined) {
    return { ok: false, code: "POLICY_DENIED" };
  }
  const checks = bindingCheckIdsFor(GATEWAY_RECEIPT_HOST).map((id) => ({ id, outcome: "pass" as const }));
  let receipt: BindingReceipt;
  try {
    receipt = issueBindingReceipt({
      workspace: request.workspace,
      sessionId: request.sessionId,
      host: GATEWAY_RECEIPT_HOST,
      checks,
      issuedAt: request.issuedAt,
      instance,
      signer,
      ...(request.ttlSeconds === undefined ? {} : { ttlSeconds: request.ttlSeconds }),
    });
  } catch {
    return { ok: false, code: "POLICY_DENIED" };
  }
  try {
    request.authority.recordIssuance?.(receipt);
  } catch {
    return { ok: false, code: "POLICY_DENIED" };
  }
  return { ok: true, receipt };
}
