use crate::state::SharedState;
use std::time::Duration;

/// Periodically re-scan every adapter and emit the unified snapshot to the UI.
/// File formats are read defensively, so a single failing source never stops the loop.
pub async fn run(shared: SharedState) {
    tokio::time::sleep(Duration::from_millis(250)).await;
    loop {
        let started = std::time::Instant::now();
        shared.scan_and_emit().await;
        let elapsed = started.elapsed();
        let delay = if elapsed > Duration::from_secs(2) {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(3)
        };
        tokio::time::sleep(delay).await;
    }
}
