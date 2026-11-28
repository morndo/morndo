use sessions::keeper::proto::{FromKeeper, ToKeeper};

#[tokio::test]
async fn hello_has_frozen_bytes() {
    let bytes = b"\x01\x2b\x00\x00\x00{\"version\":\"0-old\",\"spawned\":true,\"pid\":42}";
    let hello = FromKeeper::Hello {
        version: "0-old".into(),
        spawned: true,
        pid: Some(42),
    };
    let mut encoded = Vec::new();
    hello.write_to(&mut encoded).await.unwrap();
    assert_eq!(encoded, bytes);
    let mut reader = bytes.as_slice();
    assert_eq!(
        FromKeeper::read_from(&mut reader).await.unwrap(),
        Some(hello)
    );
    assert!(reader.is_empty());
}

#[tokio::test]
async fn stop_has_frozen_bytes() {
    let bytes =
        b"\x07\x11\x00\x00\x00\x00\x34\x12\x00\x00\x00\x00\x00\x00\x78\x56\x00\x00\x00\x00\x00\x00";
    let stop = ToKeeper::Stop {
        force: false,
        term_after_ms: 0x1234,
        kill_after_ms: 0x5678,
    };
    let mut encoded = Vec::new();
    stop.write_to(&mut encoded).await.unwrap();
    assert_eq!(encoded, bytes);
    let mut reader = bytes.as_slice();
    assert_eq!(ToKeeper::read_from(&mut reader).await.unwrap(), Some(stop));
    assert!(reader.is_empty());
}
