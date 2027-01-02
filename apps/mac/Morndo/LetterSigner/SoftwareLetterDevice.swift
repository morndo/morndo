#if DEBUG || LETTER_SIGNER_TESTS
import CryptoKit
import Foundation
import Synchronization

final class SoftwareLetterVault: LetterVault {
    private let slots = Mutex<[LetterVaultSlot: Data]>([:])

    func read(_ slot: LetterVaultSlot) throws -> Data? { slots.withLock { $0[slot] } }
    func write(_ data: Data?, to slot: LetterVaultSlot) throws { slots.withLock { $0[slot] = data } }
}

/// In-memory key and prompt for tests and the local stand-in.
final class SoftwareLetterDevice: OwnerKeyDevice {
    private var record: OwnerRecord?
    private var itemReference: Data?
    let vault: any LetterVault = SoftwareLetterVault()
    var enrollment = Data([1])
    var availability: SignerError?
    var refusal: SignerError?
    var pause: Duration?
    var onPrompt: () -> Void = {}
    private(set) var setups = 0
    private(set) var prompts = 0
    private(set) var signatures = 0

    func currentEnrollment() throws -> Data { enrollment }
    func read() throws -> OwnerRecord? {
        if let availability { throw availability }
        return record
    }
    func create() throws -> Data { P256.Signing.PrivateKey().rawRepresentation }
    func insert(_ record: OwnerRecord) throws {
        guard self.record == nil else { throw SignerError.alreadyEnrolled }
        self.record = record
        itemReference = Data(UUID().uuidString.utf8)
    }

    func reference() throws -> Data? { itemReference }
    func delete(_ reference: Data) throws -> Bool {
        guard itemReference == reference else { return false }
        record = nil
        itemReference = nil
        return true
    }


    nonisolated(nonsending) func authorizePartnerChange() async throws {
        if let refusal { throw refusal }
    }
    func publicPoint(_ wrapped: Data) throws -> Data {
        try P256.Signing.PrivateKey(rawRepresentation: wrapped).publicKey.x963Representation
    }

    nonisolated(nonsending) func authorizeSetup() async throws { setups += 1 }

    nonisolated(nonsending) func sign(_ bytes: Data, wrapped: Data, check: () async throws -> Void) async throws -> Data {
        prompts += 1
        onPrompt()
        if let pause { try await Task.sleep(for: pause) }
        if let refusal { throw refusal }
        try await check()
        signatures += 1
        return try P256.Signing.PrivateKey(rawRepresentation: wrapped).signature(for: bytes).derRepresentation
    }
}
#endif
