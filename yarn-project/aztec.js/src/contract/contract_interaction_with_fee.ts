import { ExecutionPayload, mergeExecutionPayloads } from '@aztec/entrypoints/payload';
import type { GasSettings } from '@aztec/stdlib/gas';

import type { FeePaymentMethod } from '../fee/fee_payment_method.js';
import type { Wallet } from '../wallet/wallet.js';
import { BaseContractInteraction } from './base_contract_interaction.js';
import { BatchCall } from './batch_call.js';
import type { RequestMethodOptions } from './interaction_options.js';

/** A batch of function calls to be sent as a single transaction through a wallet. */
export class ContractInteractionWithFee extends BatchCall {
  constructor(
    wallet: Wallet,
    interactions: (ExecutionPayload | BaseContractInteraction)[],
    protected feePaymentMethod: FeePaymentMethod,
    protected gasSettings: GasSettings,
    protected feePaymentOrder: 'append' | 'prepend' = 'prepend',
  ) {
    super(wallet, interactions);
  }

  /**
   * Returns an execution request that represents this operation.
   * @param options - An optional object containing additional configuration for the request generation.
   * @returns An execution payload wrapped in promise.
   */
  public override async request(options: RequestMethodOptions = {}): Promise<ExecutionPayload> {
    const feePayload = await this.feePaymentMethod.getExecutionPayload(this.gasSettings);
    const requests = await this.getRequests();
    if (this.feePaymentOrder === 'append') {
      requests.unshift(feePayload);
    } else {
      requests.push(feePayload);
    }
    const combinedPayload = mergeExecutionPayloads(requests);
    return new ExecutionPayload(
      combinedPayload.calls,
      combinedPayload.authWitnesses.concat(options.authWitnesses ?? []),
      combinedPayload.capsules.concat(options.capsules ?? []),
      combinedPayload.extraHashedArgs,
    );
  }
}
