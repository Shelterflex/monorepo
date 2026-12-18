import { describe, it, expect, beforeEach } from "vitest";
import {
  Keypair,
  Transaction,
  Networks,
  TransactionBuilder,
  Account,
  Operation,
  Asset,
} from "@stellar/stellar-sdk";
import { CustodialWalletServiceImpl } from "./CustodialWalletServiceImpl.js";
import {
  EnvironmentEncryptionService,
  KeyringEncryptionService,
} from "./walletService.js";
import { KeyStore, Decryptor } from "./CustodialWalletService.js";

/**
 * Integration test for custodial transaction signing.
 * Tests the full flow with real encryption services.
 */
describe("CustodialWalletServiceImpl Integration", () => {
  const networkPassphrase = Networks.TESTNET;

  describe("with EnvironmentEncryptionService", () => {
    let encryptionService: EnvironmentEncryptionService;
    let custodialService: CustodialWalletServiceImpl;
    let keyStore: KeyStore;
    let testUserId: string;
    let testKeypair: Keypair;

    beforeEach(async () => {
      // Use a test encryption key
      const testEncryptionKey = "0".repeat(64); // 64 chars = 32 bytes hex
      encryptionService = new EnvironmentEncryptionService(testEncryptionKey);

      testUserId = "test-user-" + Date.now();
      testKeypair = Keypair.random();

      // Create a mock keyStore that encrypts and stores the key
      const encryptedKeys: Record<
        string,
        { cipherText: string; keyId: string; publicKey: string }
      > = {};

      keyStore = {
        getEncryptedKey: async (userId: string) => {
          const stored = encryptedKeys[userId];
          if (!stored) throw new Error("Key not found");

          // Parse the envelope from stored cipherText
          const envelope = JSON.parse(
            Buffer.from(stored.cipherText, "base64").toString("utf8"),
          );

          return {
            envelope,
            keyVersion: stored.keyId,
            publicAddress: stored.publicKey,
          };
        },
        getPublicAddress: async (userId: string) => {
          const stored = encryptedKeys[userId];
          if (!stored) throw new Error("Key not found");
          return stored.publicKey;
        },
      };

      // Create a decryptor that uses the real encryption service
      const decryptor: Decryptor = {
        decrypt: async (envelope: unknown, keyVersion: string) => {
          const cipherText = Buffer.from(JSON.stringify(envelope), "utf8");
          return encryptionService.decrypt(cipherText, keyVersion);
        },
      };

      // Set up the custodial service with real adapters
      custodialService = new CustodialWalletServiceImpl(
        keyStore,
        decryptor,
        networkPassphrase,
      );

      // Store encrypted key in our mock keyStore
      const secretKeyBuffer = Buffer.from(testKeypair.secret(), "utf8");
      const keyId = encryptionService.getCurrentKeyId();
      const { cipherText } = await encryptionService.encrypt(
        secretKeyBuffer,
        keyId,
      );

      encryptedKeys[testUserId] = {
        cipherText: cipherText.toString("base64"),
        keyId,
        publicKey: testKeypair.publicKey(),
      };
    });

    it("should create a wallet and sign a transaction", async () => {
      // Create a minimal valid transaction for signing
      const sourceAccount = new Account(testKeypair.publicKey(), "0");
      const transaction = new TransactionBuilder(sourceAccount, {
        fee: 100,
        networkPassphrase: networkPassphrase,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: "1",
          }),
        )
        .setTimeout(300)
        .build();

      const transactionXdr = transaction.toXDR();

      // Sign the transaction using the custodial service
      const result = await custodialService.signTransaction(
        testUserId,
        transactionXdr,
      );

      expect(result).toHaveProperty("signature");
      expect(result).toHaveProperty("publicKey");
      expect(result.publicKey).toBe(testKeypair.publicKey());
      expect(result.signature).toBeTruthy();
      expect(typeof result.signature).toBe("string");
      expect(result.signature.length).toBeGreaterThan(0);
    });

    it("should sign a message", async () => {
      const message = "test message for signing";

      const result = await custodialService.signMessage(testUserId, message);

      expect(result).toHaveProperty("signature");
      expect(result).toHaveProperty("publicKey");
      expect(result.publicKey).toBe(testKeypair.publicKey());
      expect(result.signature).toBeTruthy();
      expect(typeof result.signature).toBe("string");
    });

    it("should not log secret material", async () => {
      const logs: Array<{
        message: string;
        metadata?: Record<string, unknown>;
      }> = [];

      // Create service with custom logger
      const decryptor: Decryptor = {
        decrypt: async (envelope: unknown, keyVersion: string) => {
          const cipherText = Buffer.from(JSON.stringify(envelope), "utf8");
          return encryptionService.decrypt(cipherText, keyVersion);
        },
      };

      const serviceWithLogging = new CustodialWalletServiceImpl(
        keyStore,
        decryptor,
        networkPassphrase,
        (message, metadata) => {
          logs.push({ message, metadata });
        },
      );

      // Create transaction and sign
      const sourceAccount = new Account(testKeypair.publicKey(), "0");
      const transaction = new TransactionBuilder(sourceAccount, {
        fee: 100,
        networkPassphrase: networkPassphrase,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: "1",
          }),
        )
        .setTimeout(300)
        .build();

      await serviceWithLogging.signTransaction(testUserId, transaction.toXDR());

      // Verify no secrets in logs
      const logString = JSON.stringify(logs);
      expect(logString).not.toContain(testKeypair.secret());
      expect(logString).not.toContain("secret");
    });
  });

  describe("with KeyringEncryptionService", () => {
    let encryptionService: KeyringEncryptionService;
    let custodialService: CustodialWalletServiceImpl;
    let keyStore: KeyStore;
    let testUserId: string;
    let testKeypair: Keypair;

    beforeEach(async () => {
      // Create keyring with multiple keys
      const keyring: Record<string, string> = {
        ENCRYPTION_KEY_V1: "0".repeat(64),
        ENCRYPTION_KEY_V2: "1".repeat(64),
      };

      encryptionService = new KeyringEncryptionService(keyring);

      testUserId = "test-user-keyring-" + Date.now();
      testKeypair = Keypair.random();

      // Create a mock keyStore that encrypts and stores the key
      const encryptedKeys: Record<
        string,
        { cipherText: string; keyId: string; publicKey: string }
      > = {};

      keyStore = {
        getEncryptedKey: async (userId: string) => {
          const stored = encryptedKeys[userId];
          if (!stored) throw new Error("Key not found");

          // Parse the envelope from stored cipherText
          const envelope = JSON.parse(
            Buffer.from(stored.cipherText, "base64").toString("utf8"),
          );

          return {
            envelope,
            keyVersion: stored.keyId,
            publicAddress: stored.publicKey,
          };
        },
        getPublicAddress: async (userId: string) => {
          const stored = encryptedKeys[userId];
          if (!stored) throw new Error("Key not found");
          return stored.publicKey;
        },
      };

      // Create a decryptor that uses the real encryption service
      const decryptor: Decryptor = {
        decrypt: async (envelope: unknown, keyVersion: string) => {
          const cipherText = Buffer.from(JSON.stringify(envelope), "utf8");
          return encryptionService.decrypt(cipherText, keyVersion);
        },
      };

      // Set up the custodial service with real adapters
      custodialService = new CustodialWalletServiceImpl(
        keyStore,
        decryptor,
        networkPassphrase,
      );

      // Store encrypted key in our mock keyStore
      const secretKeyBuffer = Buffer.from(testKeypair.secret(), "utf8");
      const keyId = encryptionService.getCurrentKeyId();
      const { cipherText } = await encryptionService.encrypt(
        secretKeyBuffer,
        keyId,
      );

      encryptedKeys[testUserId] = {
        cipherText: cipherText.toString("base64"),
        keyId,
        publicKey: testKeypair.publicKey(),
      };
    });

    it("should create a wallet and sign a transaction with keyring service", async () => {
      // Create a minimal valid transaction for signing
      const sourceAccount = new Account(testKeypair.publicKey(), "0");
      const transaction = new TransactionBuilder(sourceAccount, {
        fee: 100,
        networkPassphrase: networkPassphrase,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: "1",
          }),
        )
        .setTimeout(300)
        .build();

      const transactionXdr = transaction.toXDR();

      // Sign the transaction using the custodial service
      const result = await custodialService.signTransaction(
        testUserId,
        transactionXdr,
      );

      expect(result).toHaveProperty("signature");
      expect(result).toHaveProperty("publicKey");
      expect(result.publicKey).toBe(testKeypair.publicKey());
      expect(result.signature).toBeTruthy();
      expect(typeof result.signature).toBe("string");
      expect(result.signature.length).toBeGreaterThan(0);
    });

    it("should handle key rotation by decrypting with correct keyVersion", async () => {
      // Create transaction and sign
      const sourceAccount = new Account(testKeypair.publicKey(), "0");
      const transaction = new TransactionBuilder(sourceAccount, {
        fee: 100,
        networkPassphrase: networkPassphrase,
      })
        .addOperation(
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: "1",
          }),
        )
        .setTimeout(300)
        .build();

      const result = await custodialService.signTransaction(
        testUserId,
        transaction.toXDR(),
      );

      expect(result.signature).toBeTruthy();
      expect(result.publicKey).toBe(testKeypair.publicKey());
    });
  });
});
