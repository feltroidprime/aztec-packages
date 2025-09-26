import { EcdsaRAccountContract, EcdsaRSSHAccountContract } from '@aztec/accounts/ecdsa';
import { SchnorrAccountContract } from '@aztec/accounts/schnorr';
import { StubAccountContractArtifact, createStubAccount } from '@aztec/accounts/stub';
import { getIdentities } from '@aztec/accounts/utils';
import {
  type Account,
  type AccountContract,
  AccountManager,
  type Aliased,
  BaseWallet,
  FeeJuicePaymentMethod,
  type FeeOptions,
  type FeePaymentMethod,
  SignerlessAccount,
  type SimulateMethodOptions,
  UniqueNote,
  type UserFeeOptions,
  getContractInstanceFromInstantiationParams,
  getGasLimits,
} from '@aztec/aztec.js';
import { DefaultMultiCallEntrypoint } from '@aztec/entrypoints/multicall';
import { ExecutionPayload, mergeExecutionPayloads } from '@aztec/entrypoints/payload';
import { Fr } from '@aztec/foundation/fields';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import type { LogFn } from '@aztec/foundation/log';
import type { PXEServiceConfig } from '@aztec/pxe/config';
import { createPXEService, getPXEServiceConfig } from '@aztec/pxe/server';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { GasSettings } from '@aztec/stdlib/gas';
import type { AztecNode, PXE, PXEInfo } from '@aztec/stdlib/interfaces/client';
import { deriveSigningKey } from '@aztec/stdlib/keys';
import type { NotesFilter } from '@aztec/stdlib/note';
import type { TxExecutionRequest, TxProvingResult, TxSimulationResult } from '@aztec/stdlib/tx';

import type { WalletDB } from '../storage/wallet_db.js';
import { extractECDSAPublicKeyFromBase64String } from './ecdsa.js';
import { printGasEstimates } from './options/fees.js';

export const AccountTypes = ['schnorr', 'ecdsasecp256r1', 'ecdsasecp256r1ssh', 'ecdsasecp256k1'] as const;
export type AccountType = (typeof AccountTypes)[number];

export const BASE_FEE_PADDING = 0.5;

export class CLIWallet extends BaseWallet {
  private feePaymentMethod?: FeePaymentMethod;
  private accountCache = new Map<string, Account>();

  constructor(
    pxe: PXE,
    node: AztecNode,
    private userLog: LogFn,
    private db?: WalletDB,
  ) {
    super(pxe, node);
  }

  setFeePaymentMethod(feePaymentMethod: FeePaymentMethod) {
    this.feePaymentMethod = feePaymentMethod;
  }

  override async getDefaultFeeOptions(address: AztecAddress, userFeeOptions?: UserFeeOptions): Promise<FeeOptions> {
    const maxFeesPerGas =
      userFeeOptions?.gasSettings?.maxFeesPerGas ??
      (await this.aztecNode.getCurrentBaseFees()).mul(1 + BASE_FEE_PADDING);
    const paymentMethod = !userFeeOptions?.includesPaymentMethod
      ? (this.feePaymentMethod ?? new FeeJuicePaymentMethod(address))
      : undefined;
    const gasSettings = GasSettings.default({ ...userFeeOptions?.gasSettings, maxFeesPerGas });
    this.log.debug(`Using L2 gas settings`, gasSettings);
    return { gasSettings, paymentMethod };
  }

  static async create(
    node: AztecNode,
    log: LogFn,
    db?: WalletDB,
    overridePXEServiceConfig?: Partial<PXEServiceConfig>,
  ): Promise<CLIWallet> {
    const pxeConfig = Object.assign(getPXEServiceConfig(), overridePXEServiceConfig);
    const pxe = await createPXEService(node, pxeConfig);
    return new CLIWallet(pxe, node, log, db);
  }

  override async getAccounts(): Promise<Aliased<AztecAddress>[]> {
    const accounts = (await this.db?.listAliases('accounts')) ?? [];
    return Promise.resolve(accounts.map(({ key, value }) => ({ alias: value, item: AztecAddress.fromString(key) })));
  }

  override async createTxExecutionRequestFromPayloadAndFee(
    executionPayload: ExecutionPayload,
    from: AztecAddress,
    feeOptions: FeeOptions,
  ): Promise<TxExecutionRequest> {
    const isFeePayer = feeOptions.paymentMethod ? from.equals(await feeOptions.paymentMethod.getFeePayer()) : false;
    const feeExecutionPayload = await feeOptions.paymentMethod?.getExecutionPayload();
    const endSetup = !!feeExecutionPayload && feeExecutionPayload.calls.length === 0;
    const executionOptions = { txNonce: Fr.random(), cancellable: true, isFeePayer, endSetup };
    const fromAccount = await this.getAccountFromAddress(from);
    const combinedExecutionPayload = mergeExecutionPayloads([
      feeExecutionPayload ?? ExecutionPayload.empty(),
      executionPayload,
    ]);
    return fromAccount.createTxExecutionRequest(combinedExecutionPayload, feeOptions.gasSettings, executionOptions);
  }

  private async createCancellationTxExecutionRequest(from: AztecAddress, txNonce: Fr, increasedFee: FeeOptions) {
    const isFeePayer = increasedFee.paymentMethod ? from.equals(await increasedFee.paymentMethod.getFeePayer()) : false;
    const feeExecutionPayload = await increasedFee.paymentMethod?.getExecutionPayload();
    const endSetup = !!feeExecutionPayload && feeExecutionPayload.calls.length === 0;
    const executionOptions = { txNonce, cancellable: true, isFeePayer, endSetup };
    const fromAccount = await this.getAccountFromAddress(from);
    return await fromAccount.createTxExecutionRequest(
      feeExecutionPayload ?? ExecutionPayload.empty(),
      increasedFee.gasSettings,
      executionOptions,
    );
  }

  async proveCancellationTx(from: AztecAddress, txNonce: Fr, increasedFee: FeeOptions): Promise<TxProvingResult> {
    const cancellationTxRequest = await this.createCancellationTxExecutionRequest(from, txNonce, increasedFee);
    return await this.pxe.proveTx(cancellationTxRequest);
  }

  override async getAccountFromAddress(address: AztecAddress) {
    let account: Account | undefined;
    if (address.equals(AztecAddress.ZERO)) {
      const chainInfo = await this.getChainInfo();
      account = new SignerlessAccount(
        new DefaultMultiCallEntrypoint(chainInfo.chainId.toNumber(), chainInfo.version.toNumber()),
      );
    } else if (this.accountCache.has(address.toString())) {
      return this.accountCache.get(address.toString())!;
    } else {
      const accountManager = await this.createOrRetrieveAccount(address);
      account = await accountManager.getAccount();
    }

    if (!account) {
      throw new Error(`Account not found in wallet for address: ${address}`);
    }
    return account;
  }

  private async createAccount(secret: Fr, salt: Fr, contract: AccountContract): Promise<AccountManager> {
    const accountManager = await AccountManager.create(this, secret, contract, salt);

    const instance = await accountManager.getInstance();
    const artifact = await contract.getContractArtifact();

    await this.pxe.registerContract({ artifact, instance });
    await this.pxe.registerAccount(secret, (await accountManager.getCompleteAddress()).partialAddress);
    this.accountCache.set(accountManager.getAddress().toString(), await accountManager.getAccount());
    return accountManager;
  }

  async createOrRetrieveAccount(
    address?: AztecAddress,
    secretKey?: Fr,
    type: AccountType = 'schnorr',
    salt?: Fr,
    publicKey?: string,
  ): Promise<AccountManager> {
    let account;

    salt ??= Fr.ZERO;

    if (this.db && address) {
      ({ type, secretKey, salt } = await this.db.retrieveAccount(address));
    }

    if (!secretKey) {
      throw new Error('Cannot retrieve/create wallet without secret key');
    }

    switch (type) {
      case 'schnorr': {
        account = await this.createAccount(secretKey, salt, new SchnorrAccountContract(deriveSigningKey(secretKey)));
        break;
      }
      case 'ecdsasecp256r1': {
        account = await this.createAccount(
          secretKey,
          salt,
          new EcdsaRAccountContract(deriveSigningKey(secretKey).toBuffer()),
        );
        break;
      }
      case 'ecdsasecp256r1ssh': {
        let publicSigningKey;
        if (this.db && address) {
          publicSigningKey = await this.db.retrieveAccountMetadata(address, 'publicSigningKey');
        } else if (publicKey) {
          const identities = await getIdentities();
          const foundIdentity = identities.find(
            identity => identity.type === 'ecdsa-sha2-nistp256' && identity.publicKey === publicKey,
          );
          if (!foundIdentity) {
            throw new Error(`Identity for public key ${publicKey} not found in the SSH agent`);
          }
          publicSigningKey = extractECDSAPublicKeyFromBase64String(foundIdentity.publicKey);
        } else {
          throw new Error('Public key must be provided for ECDSA SSH account');
        }
        account = await this.createAccount(secretKey, salt, new EcdsaRSSHAccountContract(publicSigningKey));
        break;
      }
      default: {
        throw new Error(`Unsupported account type: ${type}`);
      }
    }

    return account;
  }

  private async getFakeAccountDataFor(address: AztecAddress) {
    const chainInfo = await this.getChainInfo();
    const originalAccount = await this.getAccountFromAddress(address);
    const originalAddress = originalAccount.getCompleteAddress();
    const { contractInstance } = await this.pxe.getContractMetadata(originalAddress.address);
    if (!contractInstance) {
      throw new Error(`No contract instance found for address: ${originalAddress.address}`);
    }
    const stubAccount = createStubAccount(originalAddress, chainInfo);
    const instance = await getContractInstanceFromInstantiationParams(StubAccountContractArtifact, {
      salt: Fr.random(),
    });
    return {
      account: stubAccount,
      instance,
      artifact: StubAccountContractArtifact,
    };
  }

  override async simulateTx(
    executionPayload: ExecutionPayload,
    opts: SimulateMethodOptions,
  ): Promise<TxSimulationResult> {
    let simulationResults;
    const feeOptions = opts.fee?.estimateGas
      ? await this.getFeeOptionsForGasEstimation(opts.from, opts.fee)
      : await this.getDefaultFeeOptions(opts.from, opts.fee);
    const isFeePayer = feeOptions.paymentMethod
      ? opts.from.equals(await feeOptions.paymentMethod.getFeePayer())
      : false;
    const endSetup = feeOptions.paymentMethod ? opts.from.equals(await feeOptions.paymentMethod.getFeePayer()) : false;
    const executionOptions = { txNonce: Fr.random(), cancellable: true, isFeePayer, endSetup };
    const feeExecutionPayload = await feeOptions.paymentMethod?.getExecutionPayload();
    const combinedExecutionPayload = mergeExecutionPayloads([
      feeExecutionPayload ?? ExecutionPayload.empty(),
      executionPayload,
    ]);
    // Kernelless simulations using the multicall entrypoints are not currently supported,
    // since we only override proper account contracts.
    // TODO: allow disabling kernels even when no overrides are necessary
    if (opts.from.equals(AztecAddress.ZERO)) {
      const fromAccount = await this.getAccountFromAddress(opts.from);
      const txRequest = await fromAccount.createTxExecutionRequest(
        combinedExecutionPayload,
        feeOptions.gasSettings,
        executionOptions,
      );
      simulationResults = await this.pxe.simulateTx(
        txRequest,
        true /* simulatePublic */,
        opts?.skipTxValidation,
        opts?.skipFeeEnforcement ?? true,
      );
    } else {
      const { account: fromAccount, instance, artifact } = await this.getFakeAccountDataFor(opts.from);
      const txRequest = await fromAccount.createTxExecutionRequest(
        combinedExecutionPayload,
        feeOptions.gasSettings,
        executionOptions,
      );
      const contractOverrides = {
        [opts.from.toString()]: { instance, artifact },
      };
      simulationResults = await this.pxe.simulateTx(txRequest, true /* simulatePublic */, true, true, {
        contracts: contractOverrides,
      });
    }
    if (opts.fee?.estimateGas) {
      const limits = getGasLimits(simulationResults, opts.fee?.estimatedGasPadding);
      printGasEstimates(feeOptions, limits, this.userLog);
    }
    return simulationResults;
  }

  // Recently added when having the wallet instantiate PXE as PXE is now hidden. This forced me to expose this when
  // refactoring `checkTx` cli-wallet command.
  getContracts(): Promise<AztecAddress[]> {
    return this.pxe.getContracts();
  }

  // Recently added when having the wallet instantiate PXE as PXE is now hidden. This forced me to expose this when
  // refactoring `checkTx` cli-wallet command.
  getNotes(filter: NotesFilter): Promise<UniqueNote[]> {
    return this.pxe.getNotes(filter);
  }

  // Recently added when having the wallet instantiate PXE as PXE is now hidden. This forced me to expose this when
  // refactoring `bridge_fee_juice` cli-wallet command.
  // TODO: This should most likely just be refactored to getProtocolContractAddresses.
  getPXEInfo(): Promise<PXEInfo> {
    return this.pxe.getPXEInfo();
  }
}
