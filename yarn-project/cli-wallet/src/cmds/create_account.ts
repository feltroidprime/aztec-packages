import { AztecAddress, type AztecNode, type DeployAccountMethodOptions } from '@aztec/aztec.js';
import { prettyPrintJSON } from '@aztec/cli/cli-utils';
import { Fr } from '@aztec/foundation/fields';
import type { LogFn, Logger } from '@aztec/foundation/log';
import { GasSettings } from '@aztec/stdlib/gas';

import { DEFAULT_TX_TIMEOUT_S } from '../utils/cli_wallet_and_node_wrapper.js';
import { CLIFeeArgs, SELF_DEPLOYMENT_BASE_FEE_PADDING } from '../utils/options/fees.js';
import { printProfileResult } from '../utils/profiling.js';
import { type AccountType, CLIWallet } from '../utils/wallet.js';

export async function createAccount(
  wallet: CLIWallet,
  aztecNode: AztecNode,
  accountType: AccountType,
  secretKey: Fr | undefined,
  publicKey: string | undefined,
  alias: string | undefined,
  registerOnly: boolean,
  skipInitialization: boolean,
  publicDeploy: boolean,
  registerClass: boolean,
  wait: boolean,
  feeOpts: CLIFeeArgs,
  json: boolean,
  verbose: boolean,
  debugLogger: Logger,
  log: LogFn,
) {
  secretKey ??= Fr.random();

  const account = await wallet.createOrRetrieveAccount(
    undefined /* address, we don't have it yet */,
    secretKey,
    accountType,
    Fr.ZERO,
    publicKey,
  );
  const { salt } = account.getInstance();
  const { address, publicKeys, partialAddress } = await account.getCompleteAddress();

  const out: Record<string, any> = {};
  if (json) {
    out.address = address;
    out.publicKey = publicKeys;
    if (secretKey) {
      out.secretKey = secretKey;
    }
    out.partialAddress = partialAddress;
    out.salt = salt;
    out.initHash = account.getInstance().initializationHash;
    out.deployer = account.getInstance().deployer;
  } else {
    log(`\nNew account:\n`);
    log(`Address:         ${address.toString()}`);
    log(`Public key:      ${publicKeys.toString()}`);
    if (secretKey) {
      log(`Secret key:     ${secretKey.toString()}`);
    }
    log(`Partial address: ${partialAddress.toString()}`);
    log(`Salt:            ${salt.toString()}`);
    log(`Init hash:       ${account.getInstance().initializationHash.toString()}`);
    log(`Deployer:        ${account.getInstance().deployer.toString()}`);
  }

  let tx;
  let txReceipt;
  if (!registerOnly) {
    const { paymentMethod, gasSettings, feePayer } = await feeOpts.toWalletFeeOptions(wallet, address);

    const delegatedDeployment = !account.getAddress().equals(feePayer);
    console.log(`delegated deployment: ${delegatedDeployment}`);
    console.log(`feePayer ${feePayer}`);
    const from = delegatedDeployment ? feePayer : AztecAddress.ZERO;

    const deployAccountOpts: DeployAccountMethodOptions = {
      skipClassPublication: !registerClass,
      skipInstancePublication: !publicDeploy,
      skipInitialization,
      from,
    };

    if (!delegatedDeployment) {
      const maxFeesPerGas =
        gasSettings?.maxFeesPerGas ?? (await aztecNode.getCurrentBaseFees()).mul(1 + SELF_DEPLOYMENT_BASE_FEE_PADDING);
      deployAccountOpts.fee = {
        paymentMethod,
        gasSettings: GasSettings.default({ ...gasSettings, maxFeesPerGas }),
      };
    }

    console.log(deployAccountOpts);
    const deployMethod = await account.getDeployMethod();
    const { estimatedGas } = await deployMethod.simulate({
      ...deployAccountOpts,
      fee: { ...deployAccountOpts.fee, estimateGas: true },
    });

    if (feeOpts.estimateOnly) {
      if (json) {
        out.fee = {
          gasLimits: {
            da: estimatedGas.gasLimits.daGas,
            l2: estimatedGas.gasLimits.l2Gas,
          },
          teardownGasLimits: {
            da: estimatedGas.teardownGasLimits.daGas,
            l2: estimatedGas.teardownGasLimits,
          },
        };
      }
    } else {
      const provenTx = await deployMethod.prove({
        ...deployAccountOpts,
        fee: deployAccountOpts.fee
          ? {
              ...deployAccountOpts.fee,
              gasSettings: GasSettings.from({ ...(deployAccountOpts.fee.gasSettings as GasSettings), ...estimatedGas }),
            }
          : undefined,
      });
      if (verbose) {
        printProfileResult(provenTx.stats!, log);
      }
      tx = provenTx.send();

      const txHash = await tx.getTxHash();
      debugLogger.debug(`Account contract tx sent with hash ${txHash.toString()}`);
      out.txHash = txHash;
      if (wait) {
        if (!json) {
          log(`\nWaiting for account contract deployment...`);
        }
        txReceipt = await tx.wait({ timeout: DEFAULT_TX_TIMEOUT_S });
        out.txReceipt = {
          status: txReceipt.status,
          transactionFee: txReceipt.transactionFee,
        };
      }
    }
  }

  if (json) {
    log(prettyPrintJSON(out));
  } else {
    if (tx) {
      log(`Deploy tx hash:  ${(await tx.getTxHash()).toString()}`);
    }
    if (txReceipt) {
      log(`Deploy tx fee:   ${txReceipt.transactionFee}`);
    }
  }

  return { alias, address, secretKey, salt };
}
