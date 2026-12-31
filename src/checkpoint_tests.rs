use crate::builder::{Input, identity, scaffold};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn manifest() -> Value {
    json!({
        "name": "counter", "chain": "mock", "chain_id": 123,
        "rpc_urls": ["https://rpc.invalid"],
        "contracts": [{
            "alias": "counter", "address": "0x1111111111111111111111111111111111111111",
            "start_block": 100,
            "abi": [
                {"type":"event", "name":"Added", "anonymous":false,
                 "inputs":[{"name":"amount","type":"uint256","indexed":false}]},
                {"type":"event", "name":"Removed", "anonymous":false,
                 "inputs":[{"name":"amount","type":"uint256","indexed":false}]}
            ]
        }]
    })
}

// A checkpoint also depends on the range covered by the local backfill.
fn checkpoint_key(mut manifest: Value) -> (u64, String, u64, String) {
    let contract = &mut manifest["contracts"][0];
    contract["abi"]
        .as_array_mut()
        .unwrap()
        .sort_by_cached_key(Value::to_string);
    let input: Input = serde_json::from_value(manifest.clone()).unwrap();
    let contract = &input.contracts[0];
    let files = scaffold(serde_json::from_value(manifest).unwrap()).unwrap();
    let (chain, address, first_block) = (
        input.chain_id,
        contract.address.clone(),
        contract.start_block.unwrap(),
    );
    let (_, data) = identity(input, files).unwrap();
    (chain, address, first_block, data)
}

#[test]
fn checkpoint_resumes_only_the_same_index() {
    let original = manifest();
    let segments = vec![b"segment-a".to_vec(), b"segment-b".to_vec()];
    let checkpoints = BTreeMap::from([(checkpoint_key(original.clone()), (199, segments))]);
    let resume = |input| checkpoints.get(&checkpoint_key(input));

    for (field, replacement) in [
        ("/chain_id", json!(124)),
        (
            "/contracts/0/address",
            json!("0x2222222222222222222222222222222222222222"),
        ),
        ("/contracts/0/abi/0/inputs/0/type", json!("uint128")),
        ("/contracts/0/start_block", json!(101)),
    ] {
        let mut changed = original.clone();
        *changed.pointer_mut(field).unwrap() = replacement;
        assert!(resume(changed).is_none(), "resumed after changing {field}");
    }

    let saved = resume(original.clone()).unwrap();
    let mut reordered = original;
    reordered["contracts"][0]["abi"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let resumed = resume(reordered).unwrap();
    assert_eq!(resumed.0 + 1, 200);
    assert!(std::ptr::eq(&saved.1, &resumed.1));
}
