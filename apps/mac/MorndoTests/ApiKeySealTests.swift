import CryptoKit
import Foundation
import Testing
@testable import Morndo

/// Seals the sample key with CryptoKit, the way the node opens a transfer. It writes
/// `apps/node-agent/test/fixtures/cryptokit-transfer.json`, including this Mac's introduction, only when
/// `MORNDO_WRITE_CRYPTOKIT_FIXTURE=1`. Without that, it seals and checks and leaves the fixture alone.
/// The app will hold the signing keys in the Secure Enclave; this test uses software keys of the same algorithms
/// and never touches the enclave.
struct ApiKeySealTests {
    private static let sampleKey = "sk-sample-0000aaaa1111"
    private static let nodeSeed = "morndo-sample-xwing-seed-0000001"
    private static let mldsaSeed = "morndo-sample-mldsa65-seed-00001"
    private static let p256Scalar = "morndo-sample-p256-scalar-00001!"
    private static let macFingerprint = "f946bb8b 3514c43e 711f08e3 dcb6ab49 36d4efb8"

    @Test("a transfer sealed and signed on the Mac opens on the node")
    func sealedTransferOpensOnTheNode() throws {
        let nodePublic = try decodeHex(SampleNodeKey.publicKeyHex)
        try #require(nodePublic.count == 1216)
        let nodeSeed = Data(Self.nodeSeed.utf8)
        let mldsaSeed = Data(Self.mldsaSeed.utf8)
        let p256Scalar = Data(Self.p256Scalar.utf8)
        try #require(nodeSeed.count == 32 && mldsaSeed.count == 32 && p256Scalar.count == 32)

        // Software keys, the same algorithms the Secure Enclave will hold. The seeds are fixed samples.
        let mldsa = try MLDSA65.PrivateKey(seedRepresentation: mldsaSeed, publicKey: nil)
        let p256 = try P256.Signing.PrivateKey(rawRepresentation: p256Scalar)
        let mldsaPublic = mldsa.publicKey.rawRepresentation
        let p256Public = p256.publicKey.x963Representation
        try #require(mldsaPublic.count == 1952)
        try #require(p256Public.count == 65 && p256Public.first == 4)

        let macFingerprint = grouped(mldsaPublic + p256Public)
        let nodeFingerprint = grouped(nodePublic)
        try #require(nodeFingerprint == SampleNodeKey.fingerprint)
        try #require(macFingerprint == Self.macFingerprint)
        let transferId = Data("sample-transfer!".utf8)
        try #require(transferId.count == 16)

        let expiry: UInt64 = 1_900_000_000_000
        var context = Data("morndo-api-key/v1\0".utf8)
        context.append(transferId)
        context.append(u16("sample-node"))
        context.append(u16("anthropic"))
        context.append(u16("sample-pool"))
        context.append(u16(nodeFingerprint))
        context.append(u16(macFingerprint))
        context.append(be64(expiry))

        let plain = try JSONSerialization.data(withJSONObject: [
            "v": 1,
            "key": Self.sampleKey,
            "termsRevision": "2026-10-25",
            "termsBy": "owner-sample",
            "ownAccount": true,
            "cap": 17.25,
        ] as [String: Any], options: [.sortedKeys])

        let recipient = try XWingMLKEM768X25519.PublicKey(rawRepresentation: nodePublic)
        var sender = try HPKE.Sender(
            recipientKey: recipient,
            ciphersuite: .XWingMLKEM768X25519_SHA256_AES_GCM_256,
            info: context
        )
        let ciphertext = try sender.seal(plain, authenticating: context)
        let enc = sender.encapsulatedKey
        try #require(enc.count == 1120)
        try #require(ciphertext.count == plain.count + 16)

        var signed = Data("morndo-api-key-sig/v1\0".utf8)
        for part in [enc, ciphertext, context] {
            signed.append(be32(UInt32(part.count)))
            signed.append(part)
        }
        let mldsaSignature = try mldsa.signature(for: signed)
        let p256Signature = try p256.signature(for: signed).rawRepresentation
        let p256Raw = try P256.Signing.ECDSASignature(rawRepresentation: p256Signature)
        try #require(mldsaSignature.count == 3309)
        try #require(p256Signature.count == 64)
        try #require(mldsa.publicKey.isValidSignature(mldsaSignature, for: signed))
        try #require(p256.publicKey.isValidSignature(p256Raw, for: signed))

        let introduction = ApiKeySealing.introduction(nodeId: "sample-node", mldsaPublic: mldsaPublic, p256Public: p256Public)
        let introMldsa = try mldsa.signature(for: introduction)
        let introP256 = try p256.signature(for: introduction).rawRepresentation
        try #require(mldsa.publicKey.isValidSignature(introMldsa, for: introduction))
        try #require(p256.publicKey.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: introP256), for: introduction))

        guard ProcessInfo.processInfo.environment["MORNDO_WRITE_CRYPTOKIT_FIXTURE"] == "1" else { return }

        let fixture = repositoryRoot()
            .appending(path: "apps")
            .appending(path: "node-agent")
            .appending(path: "test")
            .appending(path: "fixtures")
            .appending(path: "cryptokit-transfer.json")
        try #require(fixture.path.hasSuffix("apps/node-agent/test/fixtures/cryptokit-transfer.json"))
        let body: [String: Any] = [
            "seed": nodeSeed.map { String(format: "%02x", $0) }.joined(),
            "nodeId": "sample-node",
            "expiry": NSNumber(value: expiry),
            "nodeFingerprint": nodeFingerprint,
            "macFingerprint": macFingerprint,
            "mldsaPublic": b64(mldsaPublic),
            "p256Public": b64(p256Public),
            "introduction": [
                "mldsaPublic": b64(mldsaPublic),
                "p256Public": b64(p256Public),
                "mldsaSignature": b64(introMldsa),
                "p256Signature": b64(introP256),
            ],
            "transfer": [
                "enc": b64(enc),
                "ciphertext": b64(ciphertext),
                "context": b64(context),
                "mldsaPublic": b64(mldsaPublic),
                "p256Public": b64(p256Public),
                "mldsaSignature": b64(mldsaSignature),
                "p256Signature": b64(p256Signature),
            ],
        ]
        var data = try JSONSerialization.data(withJSONObject: body, options: [.prettyPrinted, .sortedKeys])
        data.append(0x0a)
        let written = String(decoding: data, as: UTF8.self)
        try #require(!written.contains(Self.sampleKey))
        try FileManager.default.createDirectory(at: fixture.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: fixture, options: .atomic)
    }
}

private func repositoryRoot() -> URL {
    URL(filePath: #filePath)
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
}

private func b64(_ data: Data) -> String { data.base64EncodedString() }

private func be16(_ value: UInt16) -> Data {
    var be = value.bigEndian
    return withUnsafeBytes(of: &be) { Data($0) }
}

private func be32(_ value: UInt32) -> Data {
    var be = value.bigEndian
    return withUnsafeBytes(of: &be) { Data($0) }
}

private func be64(_ value: UInt64) -> Data {
    var be = value.bigEndian
    return withUnsafeBytes(of: &be) { Data($0) }
}

private func u16(_ text: String) -> Data {
    let body = Data(text.utf8)
    return be16(UInt16(body.count)) + body
}

private func grouped(_ data: Data) -> String {
    let digest = Data(SHA256.hash(data: data).prefix(20))
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return stride(from: 0, to: 40, by: 8).map { offset in
        let start = hex.index(hex.startIndex, offsetBy: offset)
        let end = hex.index(start, offsetBy: 8)
        return String(hex[start..<end])
    }.joined(separator: " ")
}

private func decodeHex(_ hex: String) throws -> Data {
    try #require(hex.count.isMultiple(of: 2), "the node public key hex is an odd length")
    var data = Data()
    data.reserveCapacity(hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        let byte = try #require(UInt8(hex[index..<next], radix: 16), "the node public key hex is not hex")
        data.append(byte)
        index = next
    }
    return data
}
