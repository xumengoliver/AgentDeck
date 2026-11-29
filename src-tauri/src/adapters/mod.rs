pub mod claude;
pub mod codex;
pub mod cursor;
pub mod dsh;
pub mod gemini;
pub mod opencode;
pub mod zcode;

use crate::adapter::Adapter;

pub fn default_adapters() -> Vec<Box<dyn Adapter>> {
    vec![
        Box::new(claude::ClaudeAdapter::new()),
        Box::new(codex::CodexAdapter::new()),
        Box::new(dsh::DshAdapter::new()),
        Box::new(opencode::OpenCodeAdapter::new()),
        Box::new(zcode::ZCodeAdapter::new()),
        Box::new(gemini::GeminiAdapter::new()),
        Box::new(cursor::CursorAdapter::new()),
    ]
}
