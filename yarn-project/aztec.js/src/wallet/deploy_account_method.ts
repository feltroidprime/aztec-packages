import { type ExecutionPayload, mergeExecutionPayloads } from '@aztec/entrypoints/payload';
import { Fr } from '@aztec/foundation/fields';
import type { FieldsOf } from '@aztec/foundation/types';
import type { ContractArtifact, FunctionArtifact } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { GasSettings } from '@aztec/stdlib/gas';
import type { PublicKeys } from '@aztec/stdlib/keys';
import { type TxProfileResult, type TxProvingResult, collectOffchainEffects } from '@aztec/stdlib/tx';

import type { Contract } from '../contract/contract.js';
import type { ContractBase } from '../contract/contract_base.js';
import {
  DeployMethod,
  type DeployOptions,
  type RequestDeployMethodOptions,
  type SimulateDeployOptions,
} from '../contract/deploy_method.js';
import { DeployProvenTx } from '../contract/deploy_proven_tx.js';
import { DeploySentTx } from '../contract/deploy_sent_tx.js';
import { getGasLimits } from '../contract/get_gas_limits.js';
import type {
  ProfileMethodOptions,
  SimulationReturn,
  SimulationUserFeeOptions,
} from '../contract/interaction_options.js';
import { AccountEntrypointMetaPaymentMethod } from '../fee/account_entrypoint_meta_payment_method.js';
import { FeeJuicePaymentMethod } from '../fee/fee_juice_payment_method.js';
import type { FeePaymentMethod } from '../fee/fee_payment_method.js';
import type { Wallet } from './index.js';

export type EmbeddedFeePaymentMethodOptions = {
  paymentMethod: FeePaymentMethod;
  gasSettings: GasSettings | Partial<FieldsOf<GasSettings>>;
};

export type RequestDeployAccountMethodOptions = Omit<RequestDeployMethodOptions, 'contractAddressSalt' | 'deployer'> & {
  fee?: EmbeddedFeePaymentMethodOptions;
};

export type DeployAccountMethodOptions = Omit<DeployOptions, 'contractAddressSalt' | 'fee' | 'universalDeploy'> & {
  fee?: EmbeddedFeePaymentMethodOptions;
};

export type SimulateDeployAccountMethodOptions = Omit<SimulateDeployOptions, 'contractAddressSalt' | 'fee'> & {
  fee?: SimulationUserFeeOptions & { paymentMethod?: FeePaymentMethod };
};

export class DeployAccountMethod<TContract extends ContractBase = Contract> extends DeployMethod<TContract> {
  constructor(
    publicKeys: PublicKeys,
    wallet: Wallet,
    artifact: ContractArtifact,
    postDeployCtor: (address: AztecAddress, wallet: Wallet) => Promise<TContract>,
    private salt: Fr,
    args: any[] = [],
    constructorNameOrArtifact?: string | FunctionArtifact,
  ) {
    super(publicKeys, wallet, artifact, postDeployCtor, args, constructorNameOrArtifact);
  }

  /**
   * Returns a FeePaymentMethod that routes the original one provided as an argument
   * through the account's entrypoint. This allows an account contract to pay
   * for its own deployment and initialization.
   *
   * For more details on how the fee payment routing works see documentation of AccountEntrypointMetaPaymentMethod class.
   *
   * @param originalPaymentMethod - originalPaymentMethod The original payment method to be wrapped.
   * @returns A FeePaymentMethod that routes the original one through the account's entrypoint (AccountEntrypointMetaPaymentMethod)
   */
  private getSelfFeePaymentMethod(originalPaymentMethod?: FeePaymentMethod) {
    if (!this.address) {
      throw new Error('Instance is not yet constructed. This is a bug!');
    }
    return new AccountEntrypointMetaPaymentMethod(
      this.wallet,
      this.artifact,
      'entrypoint',
      this.address,
      originalPaymentMethod ?? new FeeJuicePaymentMethod(this.address),
    );
  }

  /**
   * Returns an array of function calls that represent this operation. Useful as a building
   * block for constructing batch requests.
   * @param options - Deployment options.
   * @returns An array of function calls.
   * @remarks This method does not have the same return type as the `request` in the ContractInteraction object,
   * it returns a promise for an array instead of a function call directly.
   */
  public override async request(opts?: RequestDeployAccountMethodOptions): Promise<ExecutionPayload> {
    const optionsWithDefaults: RequestDeployMethodOptions = {
      ...opts,
      contractAddressSalt: new Fr(this.salt),
      skipClassPublication: opts?.skipClassPublication ?? true,
      skipInstancePublication: opts?.skipInstancePublication ?? true,
      skipInitialization: opts?.skipInitialization ?? false,
    };
    let executionPayload = await super.request(optionsWithDefaults);
    if (opts?.fee && opts?.fee.paymentMethod) {
      const feePaymentMethod = this.getSelfFeePaymentMethod(opts.fee.paymentMethod);
      executionPayload = mergeExecutionPayloads([
        executionPayload,
        // Move the fee payment payload to the end, after the account contract is already constructed
        // TODO: ensure gasSettings is fully populated here
        await feePaymentMethod.getExecutionPayload(opts.fee.gasSettings as GasSettings),
      ]);
    }
    return executionPayload;
  }

  protected convertDeployAccountOptionsToDeployOptions(options: DeployAccountMethodOptions): DeployOptions {
    return {
      ...options,
      universalDeploy: true,
      fee: {
        gasSettings: options.fee?.gasSettings,
        includesPaymentMethod: !!options.fee?.paymentMethod,
      },
    };
  }

  /**
   * Simulate a deployment and profile the gate count for each function in the transaction.
   * @param options - Same options as `send`, plus extra profiling options.
   *
   * @returns An object containing the function return value and profile result.
   */
  public override async profile(options: DeployAccountMethodOptions & ProfileMethodOptions): Promise<TxProfileResult> {
    const executionPayload = await this.request(options);
    const profileOptions = {
      ...options,
      ...this.convertDeployAccountOptionsToDeployOptions(options),
    };
    return await this.wallet.profileTx(executionPayload, profileOptions);
  }

  /**
   * Send a contract deployment transaction (initialize and/or publish) using the provided options.
   * This function extends the 'send' method from the ContractFunctionInteraction class,
   * allowing us to send a transaction specifically for contract deployment.
   *
   * @param options - An object containing various deployment options such as contractAddressSalt and from.
   * @returns A SentTx object that returns the receipt and the deployed contract instance.
   */
  public override send(options: DeployAccountMethodOptions): DeploySentTx<TContract> {
    const sendTx = async () => {
      return super.send(options).getTxHash();
    };
    this.log.debug(`Sent deployment tx of ${this.artifact.name} contract`);
    return new DeploySentTx(this.wallet, sendTx, this.postDeployCtor, () => this.getInstance(options));
  }

  override async proveInternal(options: DeployAccountMethodOptions): Promise<TxProvingResult> {
    const executionPayload = await this.request(options);
    return await this.wallet.proveTx(executionPayload, this.convertDeployAccountOptionsToDeployOptions(options));
  }

  /**
   * Prove the request.
   * @param options - initialization and publication options.
   * @returns The proven tx.
   */
  public override async prove(options: DeployAccountMethodOptions): Promise<DeployProvenTx<TContract>> {
    const txProvingResult = await this.proveInternal(options);
    return await DeployProvenTx.fromProvingResult(
      this.wallet,
      txProvingResult,
      this.postDeployCtor,
      () => this.getInstance(options),
      txProvingResult.stats,
    );
  }

  /**
   * Simulate the deployment
   *
   * @param options - An optional object containing additional configuration for the simulation.
   * @returns A simulation result object containing metadata of the execution, including gas
   * estimations (if requested via options), execution statistics and emitted offchain effects
   */
  public override async simulate(options: SimulateDeployAccountMethodOptions): Promise<SimulationReturn<true>> {
    const executionPayload = await this.request({
      ...options,
      fee: options.fee?.paymentMethod
        ? {
            paymentMethod: options.fee?.paymentMethod,
            gasSettings: options.fee.gasSettings as GasSettings,
          }
        : undefined,
    });
    const simulatedTx = await this.wallet.simulateTx(executionPayload, {
      ...options,
      fee: {
        gasSettings: options.fee?.gasSettings,
        includesPaymentMethod: !!options.fee?.paymentMethod,
        estimatedGasPadding: options.fee?.estimatedGasPadding,
        estimateGas: options?.fee?.estimateGas,
      },
    });

    const { gasLimits, teardownGasLimits } = getGasLimits(simulatedTx, options.fee?.estimatedGasPadding);
    this.log.verbose(
      `Estimated gas limits for tx: DA=${gasLimits.daGas} L2=${gasLimits.l2Gas} teardownDA=${teardownGasLimits.daGas} teardownL2=${teardownGasLimits.l2Gas}`,
    );
    return {
      stats: simulatedTx.stats!,
      offchainEffects: collectOffchainEffects(simulatedTx.privateExecutionResult),
      result: undefined,
      estimatedGas: { gasLimits, teardownGasLimits },
    };
  }
}
