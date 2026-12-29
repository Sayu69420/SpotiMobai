use std::fs;
use std::path::Path;
#[cfg(windows)]
use std::ptr;

#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"spotibai-dpapi-auth-vault-v1";

#[cfg(windows)]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: if plaintext.is_empty() {
            ptr::null_mut()
        } else {
            plaintext.as_ptr() as *mut u8
        },
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptProtectData(
            &in_blob,
            windows::core::PCWSTR::null(),
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| format!("DPAPI CryptProtectData failed: {e}"))?;

        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let encrypted = slice.to_vec();
        let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut _)));
        Ok(encrypted)
    }
}

#[cfg(windows)]
pub fn dpapi_decrypt(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if ciphertext.is_empty() {
        return Err("DPAPI ciphertext is empty".to_string());
    }
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| format!("DPAPI CryptUnprotectData failed: {e}"))?;

        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let decrypted = slice.to_vec();
        let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut _)));
        Ok(decrypted)
    }
}

#[cfg(not(windows))]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Ok(plaintext.to_vec())
}

#[cfg(not(windows))]
pub fn dpapi_decrypt(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Ok(ciphertext.to_vec())
}

pub fn write_vault_file(path: &Path, json_bytes: &[u8]) -> Result<(), String> {
    let encrypted = dpapi_encrypt(json_bytes)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Create auth dir failed: {e}"))?;
    }
    let tmp = path.with_extension("vault.tmp");
    fs::write(&tmp, &encrypted).map_err(|e| format!("Write vault tmp failed: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Commit vault file failed: {e}")
    })
}

pub fn read_vault_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read(path).map_err(|e| format!("Read vault file failed: {e}"))?;
    let plain = dpapi_decrypt(&raw)?;
    Ok(Some(plain))
}

pub fn delete_vault_file(path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("Delete vault file failed: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_encrypts_and_rejects_corruption() {
        let secret = br#"{"uid":"abc123","email":"test@spotibai.app","refreshToken":"tok_xyz"}"#;
        let enc = dpapi_encrypt(secret).expect("dpapi_encrypt must succeed");
        #[cfg(windows)]
        assert_ne!(enc.as_slice(), secret, "ciphertext must differ from plaintext");
        let dec = dpapi_decrypt(&enc).expect("dpapi_decrypt must succeed");
        assert_eq!(dec.as_slice(), secret);

        #[cfg(windows)]
        {
            let mut tampered = enc.clone();
            if let Some(b) = tampered.last_mut() {
                *b ^= 0xFF;
            }
            assert!(dpapi_decrypt(&tampered).is_err(), "tampered vault must fail decryption");
            assert!(dpapi_decrypt(&[]).is_err(), "empty ciphertext must fail");
        }
    }

    #[test]
    fn vault_file_atomic_write_read_delete() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spotibai-dpapi-test-{stamp}"));
        let path = dir.join("default.vault");
        let payload = br#"{"uid":"u1","refreshToken":"r1"}"#;

        write_vault_file(&path, payload).unwrap();
        assert!(path.is_file());
        let loaded = read_vault_file(&path).unwrap().unwrap();
        assert_eq!(loaded.as_slice(), payload);

        delete_vault_file(&path).unwrap();
        assert!(!path.exists());
        assert_eq!(read_vault_file(&path).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
