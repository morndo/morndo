import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum SignerError: String, LocalizedError {
    case noEnclave = "This Mac can’t sign letters. It has no Secure Enclave."
    case noTouchID = "This Mac needs Touch ID with a fingerprint set up to sign letters."
    case notEnrolled = "Set up a fingerprint in Touch ID before signing letters."
    case unprovisioned = "This build can’t sign letters. It needs private keychain access."
    case noKey = "Set up an owner key before signing letters."
    case alreadyEnrolled = "An owner key already exists on this Mac."
    case keyLost = "The owner key is no longer usable. The fingerprints may have changed."
    case lockedOut = "Touch ID is locked. Unlock it before signing."
    case cancelled = "Not signed. Nothing was sent."
    case unavailable = "This Mac can’t use the owner key right now."
    case unsafeText = "The letter contains hidden characters or changes text direction."
    case unsupportedLetter = "This Mac can’t sign this letter format."
    case digestMismatch = "The letter doesn’t match the draft digest."
    case changed = "The letter changed. Open it again to review the new draft."

    var errorDescription: String? { rawValue }
}

struct OwnerRecord: Codable {
    let wrapped: Data
    let enrollment: Data
}

protocol OwnerKeyDevice {
    func currentEnrollment() throws -> Data
    func read() throws -> OwnerRecord?
    func create() throws -> Data
    func insert(_ record: OwnerRecord) throws
    func delete() throws
    nonisolated(nonsending) func authorizeSetup() async throws
    func publicPoint(_ wrapped: Data) throws -> Data
    nonisolated(nonsending) func sign(_ bytes: Data, wrapped: Data, check: () async throws -> Void) async throws -> Data
}

struct OwnerKey {
    private let device: any OwnerKeyDevice

    #if DEBUG || LETTER_SIGNER_TESTS
    init(device: any OwnerKeyDevice) { self.device = device }
    #endif
    #if !LETTER_SIGNER_TESTS
    init() { device = EnclaveDevice() }
    #endif

    nonisolated(nonsending) func setUp() async throws -> String {
        guard try device.read() == nil else { throw SignerError.alreadyEnrolled }
        let enrollment = try device.currentEnrollment()
        try await device.authorizeSetup()
        try Task.checkCancellation()
        return try enroll(expectedEnrollment: enrollment)
    }

    /// Called only after the owner confirms the old key should be discarded.
    func forget() throws { try device.delete() }

    func status() -> Result<String, SignerError> {
        do { return .success(try publicKey()) }
        catch SignerError.noKey {
            do {
                _ = try device.currentEnrollment()
                return .failure(.noKey)
            } catch { return .failure((error as? SignerError) ?? .unavailable) }
        } catch { return .failure((error as? SignerError) ?? .unavailable) }
    }

    /// Short fingerprint of the public key's Base64 text, using the same
    /// digest as post's owner fingerprint.
    static func comparisonCode(for publicKey: String) -> String {
        SHA256.hash(data: Data(publicKey.utf8)).prefix(8).map { String(format: "%02x", $0) }
            .enumerated().map { index, byte in index > 0 && index.isMultiple(of: 2) ? "-" + byte : byte }.joined()
    }

    static func accessGroup(appID: String?) throws -> String {
        guard let appID, appID.wholeMatch(of: /[A-Za-z0-9]+[.]com[.]morndo[.]Morndo/) != nil else {
            throw SignerError.unprovisioned
        }
        return appID
    }

    /// Explicit setup only. SecItemAdd arbitrates concurrent attempts without replacing a pin.
    func enroll() throws -> String { try enroll(expectedEnrollment: nil) }

    private func enroll(expectedEnrollment: Data?) throws -> String {
        guard try device.read() == nil else { throw SignerError.alreadyEnrolled }
        let enrollment = try device.currentEnrollment()
        if let expectedEnrollment, enrollment != expectedEnrollment { throw SignerError.keyLost }
        let wrapped = try device.create()
        let point = try device.publicPoint(wrapped)
        guard try device.currentEnrollment() == enrollment else { throw SignerError.keyLost }
        try device.insert(OwnerRecord(wrapped: wrapped, enrollment: enrollment))
        return point.base64EncodedString()
    }

    private func load() throws -> OwnerRecord {
        guard let record = try device.read() else { throw SignerError.noKey }
        do {
            guard try device.currentEnrollment() == record.enrollment else { throw SignerError.keyLost }
        } catch SignerError.notEnrolled {
            throw SignerError.keyLost
        }
        return record
    }

    func publicKey() throws -> String {
        try device.publicPoint(load().wrapped).base64EncodedString()
    }

    fileprivate nonisolated(nonsending) func sign(_ snapshot: LetterSnapshot, nonce: Data, expiresAt: UInt64,
                                             check: () async throws -> Void) async throws -> Data {
        let record = try load()
        let bytes = snapshot.bytes(nonce: nonce, expiresAt: expiresAt)
        return try await device.sign(bytes, wrapped: record.wrapped, check: check)
    }
}

extension LetterSnapshot {
    /// Re-read the complete draft before prompting and after Touch ID. A failed
    /// read must throw. Swift String equality would silently normalize edits.
    nonisolated(nonsending) func sign(with owner: OwnerKey, current: () async throws -> LetterSnapshot) async throws -> LetterApproval {
        try letter.validateReferences()
        let reviewed = fields
        nonisolated(nonsending) func check() async throws {
            try Task.checkCancellation()
            guard try await current().fields == reviewed else { throw SignerError.changed }
            try Task.checkCancellation()
        }
        try await check()
        let nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let expiresAt = UInt64(Date().timeIntervalSince1970) + 86_400
        let signature = try await owner.sign(self, nonce: nonce, expiresAt: expiresAt, check: check)
        try await check()
        return LetterApproval(letter: letter, nonce: nonce, expiresAt: expiresAt, signature: signature)
    }
}

private struct EnclaveDevice: OwnerKeyDevice {
    typealias Key = SecureEnclave.P256.Signing.PrivateKey

    func currentEnrollment() throws -> Data {
        guard SecureEnclave.isAvailable else { throw SignerError.noEnclave }
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error),
              context.biometryType == .touchID, let state = context.domainState.biometry.stateHash else {
            if error?.code == LAError.biometryLockout.rawValue { throw SignerError.lockedOut }
            if error?.code == LAError.biometryNotEnrolled.rawValue { throw SignerError.notEnrolled }
            throw SignerError.noTouchID
        }
        return state
    }

    // Specify the app ID, even if a future build puts a shared group first.
    private func item() throws -> [String: Any] {
        guard let task = SecTaskCreateFromSelf(nil) else { throw SignerError.unprovisioned }
        let appID = SecTaskCopyValueForEntitlement(task, "com.apple.application-identifier" as CFString, nil)
        let group = try OwnerKey.accessGroup(appID: appID as? String)
        let context = LAContext()
        context.interactionNotAllowed = true
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.morndo.Morndo.letter-owner",
            kSecAttrAccount as String: "v1",
            kSecAttrAccessGroup as String: group,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrSynchronizable as String: false,
            kSecUseAuthenticationContext as String: context
        ]
    }

    func read() throws -> OwnerRecord? {
        var query = try item()
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &result) {
        case errSecSuccess:
            guard let data = result as? Data,
                  let record = try? JSONDecoder().decode(OwnerRecord.self, from: data) else { throw SignerError.keyLost }
            return record
        case errSecItemNotFound: return nil
        case errSecMissingEntitlement: throw SignerError.unprovisioned
        default: throw SignerError.unavailable
        }
    }

    func insert(_ record: OwnerRecord) throws {
        var attributes = try item()
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        attributes[kSecValueData as String] = try JSONEncoder().encode(record)
        switch SecItemAdd(attributes as CFDictionary, nil) {
        case errSecSuccess: return
        case errSecDuplicateItem: throw SignerError.alreadyEnrolled
        case errSecMissingEntitlement: throw SignerError.unprovisioned
        default: throw SignerError.unavailable
        }
    }

    func delete() throws {
        switch SecItemDelete(try item() as CFDictionary) {
        case errSecSuccess, errSecItemNotFound: return
        case errSecMissingEntitlement: throw SignerError.unprovisioned
        default: throw SignerError.unavailable
        }
    }

    nonisolated(nonsending) func authorizeSetup() async throws {
        let context = LAContext()
        defer { context.invalidate() }
        try await authenticate(context, reason: "Set up the owner key for letters")
    }

    func create() throws -> Data {
        guard let acl = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                        [.privateKeyUsage, .biometryCurrentSet], nil)
        else { throw SignerError.unavailable }
        let context = LAContext()
        context.interactionNotAllowed = true
        return try Key(accessControl: acl, authenticationContext: context).dataRepresentation
    }

    func publicPoint(_ wrapped: Data) throws -> Data {
        let context = LAContext()
        context.interactionNotAllowed = true
        return try Key(dataRepresentation: wrapped, authenticationContext: context).publicKey.x963Representation
    }

    nonisolated(nonsending) func sign(_ bytes: Data, wrapped: Data, check: () async throws -> Void) async throws -> Data {
        let context = LAContext()
        defer { context.invalidate() }
        let key = try Key(dataRepresentation: wrapped, authenticationContext: context)
        try await authenticate(context, reason: "Sign the letter you reviewed")
        try await check()
        // Only this operation may use this context's newly acquired credential.
        context.interactionNotAllowed = true
        do {
            return try key.signature(for: bytes).derRepresentation
        } catch {
            // Enrollment may have changed during the prompt. Never retry
            // with a weaker policy or carry the context into another attempt.
            guard try currentEnrollment() == context.domainState.biometry.stateHash else { throw SignerError.keyLost }
            throw SignerError.unavailable
        }
    }

    private nonisolated(nonsending) func authenticate(_ context: LAContext, reason: String) async throws {
        context.touchIDAuthenticationAllowableReuseDuration = 0
        context.localizedFallbackTitle = ""
        do {
            let accepted = try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                                                            localizedReason: reason)
            guard accepted else { throw SignerError.cancelled }
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .systemCancel, .appCancel, .userFallback, .authenticationFailed:
                throw SignerError.cancelled
            case .biometryLockout: throw SignerError.lockedOut
            case .biometryNotEnrolled: throw SignerError.keyLost
            case .biometryNotAvailable: throw SignerError.noTouchID
            default: throw SignerError.unavailable
            }
        }
    }
}
