//! The results in memory do not depend on `serde_json/preserve_order`, which
//! any crate of an app can turn on for the SDK too. The program in
//! `tests/key_order/` is such an app.

use std::process::Command;

#[test]
fn one_user_is_one_target_in_each_order_of_the_attributes() {
    let out = Command::new(env!("CARGO"))
        .args(["run", "--quiet", "--locked", "--manifest-path"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/key_order/Cargo.toml"
        ))
        .arg("--target-dir")
        .arg(concat!(env!("CARGO_TARGET_TMPDIR"), "/key_order"))
        .output()
        .expect("run cargo");
    let text = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{text}");
}
