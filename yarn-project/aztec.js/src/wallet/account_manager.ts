import { Fr } from '@aztec/foundation/fields';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import {
  CompleteAddress,
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec/stdlib/contract';
import { GasSettings } from '@aztec/stdlib/gas';
import type { PXE } from '@aztec/stdlib/interfaces/client';
import { deriveKeys } from '@aztec/stdlib/keys';

import type { AccountContract } from '../account/account_contract.js';
import { AccountWithSecretKey } from '../account/account_with_secret_key.js';
import type { Salt } from '../account/index.js';
import type { AccountInterface } from '../account/interface.js';
import { Contract } from '../contract/contract.js';
import { ContractInteractionWithFee } from '../contract/contract_interaction_with_fee.js';
import { DeployMethod, type DeployOptions, type RequestDeployMethodOptions } from '../contract/deploy_method.js';
import { AccountEntrypointMetaPaymentMethod } from '../fee/account_entrypoint_meta_payment_method.js';
import { FeeJuicePaymentMethod } from '../fee/fee_juice_payment_method.js';
import type { FeePaymentMethod } from '../fee/fee_payment_method.js';
import type { Wallet } from './wallet.js';

/**
 * Options to deploy an account contract.
 */
export type DeployAccountOptions = Pick<
  DeployOptions,
  'fee' | 'skipClassPublication' | 'skipInstancePublication' | 'skipInitialization'
> & {
  /**
   * Account used for any txs to initialize and/or publish the account contract. Must be funded in order to pay for the fee.
   */
  deployAccount?: AztecAddress;
};

/**
 * Manages a user account. Provides methods for calculating the account's address, deploying the account contract,
 * and creating and registering the user wallet in the PXE Service.
 */
export class AccountManager {
  private constructor(
    private wallet: Wallet,
    private secretKey: Fr,
    private accountContract: AccountContract,
    private instance: ContractInstanceWithAddress,
    /**
     * Contract instantiation salt for the account contract
     */
    public readonly salt: Salt,
  ) {}

  static async create(wallet: Wallet, secretKey: Fr, accountContract: AccountContract, salt?: Salt) {
    const { publicKeys } = await deriveKeys(secretKey);
    salt = salt !== undefined ? new Fr(salt) : Fr.random();

    const { constructorName, constructorArgs } = (await accountContract.getInitializationFunctionAndArgs()) ?? {
      constructorName: undefined,
      constructorArgs: undefined,
    };

    const artifact = await accountContract.getContractArtifact();
    const instance = await getContractInstanceFromInstantiationParams(artifact, {
      constructorArtifact: constructorName,
      constructorArgs,
      salt: salt,
      publicKeys,
    });

    return new AccountManager(wallet, secretKey, accountContract, instance, salt);
  }

  protected getPublicKeys() {
    return this.instance.publicKeys;
  }

  protected getPublicKeysHash() {
    return this.getPublicKeys().hash();
  }

  /**
   * Returns the entrypoint for this account as defined by its account contract.
   * @returns An entrypoint.
   */
  public async getAccountInterface(): Promise<AccountInterface> {
    const chainInfo = await this.wallet.getChainInfo();
    const completeAddress = await this.getCompleteAddress();
    return this.accountContract.getInterface(completeAddress, chainInfo);
  }

  /**
   * Gets the calculated complete address associated with this account.
   * Does not require the account to have been published for public execution.
   * @returns The address, partial address, and encryption public key.
   */
  public getCompleteAddress(): Promise<CompleteAddress> {
    return CompleteAddress.fromSecretKeyAndInstance(this.secretKey, this.instance);
  }

  /**
   * Gets the address for this given account.
   * Does not require the account to have been published for public execution.
   * @returns The address.
   */
  public getAddress() {
    return this.instance.address;
  }

  /**
   * Returns the contract instance definition associated with this account.
   * Does not require the account to have been published for public execution.
   * @returns ContractInstance instance.
   */
  public getInstance(): ContractInstanceWithAddress {
    return this.instance;
  }

  /**
   * Returns a Wallet instance associated with this account. Use it to create Contract
   * instances to be interacted with from this account.
   * @returns A Wallet instance.
   */
  public async getAccount(): Promise<AccountWithSecretKey> {
    const accountInterface = await this.getAccountInterface();
    return new AccountWithSecretKey(accountInterface, this.secretKey, this.salt);
  }

  /**
   * Returns the account contract that backs this account.
   * @returns The account contract
   */
  getAccountContract(): AccountContract {
    return this.accountContract;
  }

  private async getDeployMethodWithoutBundledFeePayment(): Promise<DeployMethod> {
    const artifact = await this.accountContract.getContractArtifact();

    if (!(await this.hasInitializer())) {
      // TODO(https://github.com/AztecProtocol/aztec-packages/issues/15576):
      // there should be a path which enables an account contract's class & instance to be published,
      // even if the account contract doesn't have an initializer function. This should not throw.
      throw new Error(`Account contract ${artifact.name} does not have an initializer function to call.`);
    }

    const { constructorName, constructorArgs } = (await this.accountContract.getInitializationFunctionAndArgs()) ?? {
      constructorName: undefined,
      constructorArgs: undefined,
    };

    return new DeployMethod(
      this.getPublicKeys(),
      this.wallet,
      artifact,
      address => Contract.at(address, artifact, this.wallet),
      constructorArgs,
      constructorName,
    );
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
  private async getSelfFeePaymentMethod(originalPaymentMethod?: FeePaymentMethod) {
    const artifact = await this.accountContract.getContractArtifact();
    const account = await this.getAccount();
    const address = account.getAddress();
    return new AccountEntrypointMetaPaymentMethod(
      artifact,
      account,
      'entrypoint',
      address,
      originalPaymentMethod ?? new FeeJuicePaymentMethod(address),
    );
  }

  /**
   * Submits a tx to initialize and/or publish this account's account contract
   * (depending on the contract's design).
   * Doesn't necessarily publish the class nor publish the instance.
   * Uses the salt provided in the constructor or a randomly generated one.
   * Adds the account to the PXE Service first.
   * @param opts - Fee options to be used for the deployment.
   * @returns A SentTx object that can be waited to get the associated Wallet.
   */
  public async getDeployMethod(
    opts?: DeployAccountOptions,
    feePaymentMethod?: FeePaymentMethod,
  ): Promise<DeployMethod | ContractInteractionWithFee> {
    const deployMethod = await this.getDeployMethodWithoutBundledFeePayment();
    const optionsWithDefaults: RequestDeployMethodOptions = {
      deployer: opts?.deployAccount ?? AztecAddress.ZERO,
      contractAddressSalt: new Fr(this.salt),
      skipClassPublication: opts?.skipClassPublication ?? true,
      skipInstancePublication: opts?.skipInstancePublication ?? true,
      skipInitialization: opts?.skipInitialization ?? false,
    };
    if (!opts?.deployAccount) {
      if (!feePaymentMethod) {
        throw new Error('Either opts.deployAccount or feePaymentMethod must be set');
      }
      if (
        !opts?.fee?.gasSettings ||
        !Object.keys(opts.fee.gasSettings).some(
          key => opts.fee?.gasSettings?.[key as keyof typeof opts.fee.gasSettings] === undefined,
        )
      ) {
        throw new Error('In order to perform a self-deployment, opts.fee.gasSettings must be set');
      }
      const wrappedPaymentMethod = await this.getSelfFeePaymentMethod(feePaymentMethod);
      return new ContractInteractionWithFee(
        this.wallet,
        [await deployMethod.request(optionsWithDefaults)],
        wrappedPaymentMethod,
        opts.fee.gasSettings as GasSettings,
        'append',
      );
    }
    return deployMethod;
  }

  /**
   * Returns whether this account contract has an initializer function.
   */
  public async hasInitializer() {
    return (await this.accountContract.getInitializationFunctionAndArgs()) !== undefined;
  }
}
