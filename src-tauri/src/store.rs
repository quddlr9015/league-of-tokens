//! The app's settings and secrets. Settings are one JSON file in the folder the Electron app used, so they carry over
//! an update; secrets go to the system's key store (Keychain, Credential Manager, Secret Service).
use serde_json::{Map, Value};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// Where the app keeps its files: Application Support (macOS), AppData\Roaming (Windows) or ~/.config (Linux).
pub fn data_dir() -> PathBuf {
    dirs::config_dir().unwrap_or_default().join("League of Tokens")
}

/// One JSON file of keys and values, written whole through a temporary file.
pub struct Store {
    file: PathBuf,
    cache: Mutex<Option<Map<String, Value>>>,
}

impl Store {
    pub fn new(file: PathBuf) -> Self {
        Store { file, cache: Mutex::new(None) }
    }

    fn with<T>(&self, use_values: impl FnOnce(&mut Map<String, Value>) -> T) -> T {
        let mut cache = self.cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let values = cache.get_or_insert_with(|| fs::read(&self.file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default());
        use_values(values)
    }

    pub fn get(&self, key: &str) -> Value {
        self.with(|values| values.get(key).cloned().unwrap_or(Value::Null))
    }

    pub fn set(&self, key: &str, value: Value) {
        self.with(|values| {
            values.insert(key.to_string(), value);
            self.save(values);
        })
    }

    pub fn delete(&self, key: &str) {
        self.with(|values| {
            values.remove(key);
            self.save(values);
        })
    }

    fn save(&self, values: &Map<String, Value>) {
        let temporary = self.file.with_extension("json.tmp");
        let written = fs::create_dir_all(data_dir())
            .and_then(|_| {
                let mut options = fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                options.open(&temporary)?.write_all(&serde_json::to_vec(values)?)
            })
            .and_then(|_| fs::rename(&temporary, &self.file));
        if let Err(failure) = written {
            eprintln!("Could not save {}: {failure}", self.file.display());
        }
    }
}

const KEY_STORE_SERVICE: &str = "League of Tokens";

/// Secrets in the system's key store. A Linux desktop without one keeps them in a file only its owner can read.
pub struct Secrets {
    fallback: Store,
}

impl Secrets {
    pub fn new() -> Self {
        Secrets { fallback: Store::new(data_dir().join("secrets-local.json")) }
    }

    pub fn get(&self, key: &str) -> Option<String> {
        match keyring::Entry::new(KEY_STORE_SERVICE, key).and_then(|entry| entry.get_password()) {
            Ok(secret) => Some(secret),
            Err(_) => self.fallback.get(key).as_str().map(String::from),
        }
    }

    pub fn set(&self, key: &str, secret: &str) {
        if keyring::Entry::new(KEY_STORE_SERVICE, key).and_then(|entry| entry.set_password(secret)).is_err() {
            self.fallback.set(key, secret.into());
        }
    }

    pub fn delete(&self, key: &str) {
        let _ = keyring::Entry::new(KEY_STORE_SERVICE, key).and_then(|entry| entry.delete_credential());
        self.fallback.delete(key);
    }
}

/// A secret the Electron versions (1.6.1 and before) kept on Windows, in secrets.json in the same folder. Electron
/// encrypts with Chromium's scheme: "v10", a 12-byte nonce, then AES-256-GCM, under a key kept in the folder's
/// "Local State", itself protected for this Windows user by DPAPI. On macOS and Linux the key is in the system's key
/// store under Electron's name, which this app cannot read without asking, so people there sign in again.
#[cfg(windows)]
pub fn electron_secret(key: &str) -> Option<String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    use base64::Engine;
    let base64 = base64::engine::general_purpose::STANDARD;
    let read_json = |name: &str| fs::read(data_dir().join(name)).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let sealed = base64.decode(read_json("secrets.json")?[key].as_str()?).ok()?;
    let protected_key = base64.decode(read_json("Local State")?["os_crypt"]["encrypted_key"].as_str()?).ok()?;
    let aes_key = dpapi_unprotect(protected_key.strip_prefix(b"DPAPI")?)?;
    let body = sealed.strip_prefix(b"v10")?;
    if body.len() < 12 {
        return None;
    }
    let (nonce, ciphertext) = body.split_at(12);
    let plain = Aes256Gcm::new_from_slice(&aes_key).ok()?.decrypt(Nonce::from_slice(nonce), ciphertext).ok()?;
    String::from_utf8(plain).ok()
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    // SAFETY: input points at data for the call; on success Windows allocates output, copied here and then freed.
    unsafe {
        let no_description = std::ptr::null_mut();
        let no_entropy = std::ptr::null();
        if CryptUnprotectData(&input, no_description, no_entropy, std::ptr::null(), std::ptr::null(), 0, &mut output) == 0 {
            return None;
        }
        let plain = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Some(plain)
    }
}
