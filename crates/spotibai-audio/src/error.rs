use std::io::ErrorKind;
use spotibai_sources::SourceError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("Source error: {0}")]
    Source(#[from] SourceError),
    #[error("Decode error: {0}")]
    Decode(String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("WASAPI error: {0}")]
    Wasapi(String),
    #[error("No audio track found")]
    NoAudioTrack,
}

impl AudioError {
    pub fn is_cancelled(&self) -> bool {
        match self {
            Self::Decode(s) => s.contains("cancelled"),
            Self::Io(e) => e.kind() == ErrorKind::Interrupted,
            _ => false,
        }
    }

    pub fn is_http_forbidden_or_gone(&self) -> bool {
        match self {
            Self::Source(SourceError::HttpStatus {
                status: 403 | 410, ..
            }) => true,
            Self::Decode(s) => s.contains("HTTP 403") || s.contains("HTTP 410"),
            Self::Io(e) => e.kind() == ErrorKind::PermissionDenied,
            _ => false,
        }
    }
}

pub type AudioResult<T> = Result<T, AudioError>;
