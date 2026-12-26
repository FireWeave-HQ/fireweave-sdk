//! An app where another crate turns on `serde_json/preserve_order`: one user
//! with the same attributes in another order is still one target.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use fireweave::{init_fireweave_with, EvaluationContext, InitOptions, ResultOptions};
use serde_json::json;

fn main() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&calls);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            // The body is flat enough: the request ends with two braces.
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"}}") && stream.read_exact(&mut byte).is_ok() {
                request.push(byte[0]);
            }
            counter.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"decisions":[{"controlPointKey":"a","value":true,"found":true}]}"#;
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });

    let orders = [
        [
            ("plan", json!("pro")),
            ("team", json!([{ "x": 1, "y": 2 }])),
        ],
        [
            ("team", json!([{ "y": 2, "x": 1 }])),
            ("plan", json!("pro")),
        ],
    ];
    assert_ne!(
        json!({ "x": 1, "y": 2 }).to_string(),
        json!({ "y": 2, "x": 1 }).to_string(),
        "preserve_order is off: this test proves nothing"
    );
    let client = init_fireweave_with(
        InitOptions::remote("project-api-key_test", url),
        ResultOptions::default().with_refresh_interval(Duration::from_secs(30)),
    )
    .unwrap();
    for attributes in orders {
        let mut user = EvaluationContext::new().with_targeting_key("u-1");
        for (name, value) in attributes {
            user = user.with_attribute(name, value);
        }
        assert!(client
            .control_points
            .get_boolean_value("a", false, Some(&user)));
    }
    client.shutdown();
    assert_eq!(calls.load(Ordering::SeqCst), 1, "calls for one user");
}
