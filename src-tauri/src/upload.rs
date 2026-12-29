use reqwest::multipart;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const HASH_WEIGHT: f64 = 5.0;
const UPLOAD_WEIGHT: f64 = 94.0;
const DEFAULT_CHUNK_SIZE: usize = 5 * 1024 * 1024;
const HASH_BUFFER_SIZE: usize = 1024 * 1024;

// 与 @tauri-apps/plugin-http 的 User-Agent 保持一致，
const DESKTOP_USER_AGENT: &str = "tauri-plugin-http/2.5.7";

pub const UPLOAD_CANCELLED: &str = "UPLOAD_CANCELLED";

const MESSAGE_PROGRESS_EVENT: &str = "upload-file-progress";
const SPACE_PROGRESS_EVENT: &str = "space-upload-file-progress";

const MESSAGE_CHUNK_URL: &str = "/api/basic/v1/message/file/upload";
const MESSAGE_MERGE_URL: &str = "/api/basic/v1/message/file/merge";
const SPACE_CHUNK_URL: &str = "/api/cloud-drive/v1/space/user/upload/chunk";
const SPACE_MERGE_URL: &str = "/api/cloud-drive/v1/space/user/upload/merge";

struct UploadTaskState {
    cancel_flags: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Default for UploadTaskState {
    fn default() -> Self {
        Self { cancel_flags: Mutex::new(HashMap::new()) }
    }
}

impl UploadTaskState {
    fn register(
        &self,
        task_id: &str,
    ) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.cancel_flags.lock() {
            map.insert(task_id.to_string(), Arc::clone(&flag));
        }
        flag
    }

    fn unregister(
        &self,
        task_id: &str,
    ) {
        if let Ok(mut map) = self.cancel_flags.lock() {
            map.remove(task_id);
        }
    }

    fn request_cancel(
        &self,
        task_id: &str,
    ) -> bool {
        if let Ok(map) = self.cancel_flags.lock() {
            if let Some(flag) = map.get(task_id) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }
}

fn space_upload_task_state() -> &'static UploadTaskState {
    static STATE: OnceLock<UploadTaskState> = OnceLock::new();
    STATE.get_or_init(UploadTaskState::default)
}

#[derive(Deserialize)]
pub struct MessageUploadFileParam {
    #[serde(rename = "filePath")]
    file_path: String,
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "baseUrl")]
    base_url: String,
    #[serde(rename = "authToken")]
    auth_token: String,
    lang: String,
    #[serde(rename = "chunkSize")]
    chunk_size: Option<usize>,
    #[serde(rename = "tempFile")]
    temp_file: Option<bool>,
}

#[derive(Deserialize)]
pub struct SpaceUploadFileParam {
    #[serde(rename = "filePath")]
    file_path: String,
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "baseUrl")]
    base_url: String,
    #[serde(rename = "authToken")]
    auth_token: String,
    lang: String,
    #[serde(rename = "chunkSize")]
    chunk_size: Option<usize>,
    #[serde(rename = "taskId")]
    task_id: String,
    #[serde(rename = "fileHash")]
    file_hash: Option<String>,
    #[serde(rename = "sourceVersion")]
    source_version: Option<String>,
    #[serde(rename = "skipChunks")]
    skip_chunks: Option<Vec<usize>>,
    #[serde(rename = "parentId")]
    parent_id: String,
    #[serde(rename = "successCode")]
    success_code: Option<i64>,
}

#[derive(Deserialize)]
pub struct ComputeSpaceFileHashParam {
    #[serde(rename = "filePath")]
    file_path: String,
    #[serde(rename = "taskId")]
    task_id: Option<String>,
    #[serde(rename = "fileSize")]
    file_size: Option<u64>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIdentity {
    file_hash: String,
    source_version: String,
}

async fn source_version(file: &tokio::fs::File) -> Result<(u64, String), String> {
    let metadata = file.metadata().await.map_err(|e| format!("read file metadata failed: {e}"))?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_nanos().to_string())
        .unwrap_or_default();
    Ok((metadata.len(), format!("{}:{modified}", metadata.len())))
}

// 远端查询和实际上传分两次调用，重新打开时也要核对计算摘要时的版本。
async fn open_upload_source(
    path: &str,
    expected: &str,
) -> Result<(tokio::fs::File, u64), String> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("open file for upload failed: {e}"))?;
    let (size, version) = source_version(&file).await?;
    if version != expected {
        return Err("file changed before upload".into());
    }
    Ok((file, size))
}

async fn hash_file(
    file_path: &str,
    expected_size: Option<u64>,
    cancelled: Option<&AtomicBool>,
) -> Result<FileIdentity, String> {
    let mut file =
        tokio::fs::File::open(file_path).await.map_err(|e| format!("open file failed: {e}"))?;
    let version = source_version(&file).await?;
    if expected_size.is_some_and(|size| size != version.0) {
        return Err("file changed before upload".into());
    }

    let mut buf = vec![0u8; HASH_BUFFER_SIZE];
    let mut hasher = Sha256::new();
    loop {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            return Err(UPLOAD_CANCELLED.to_string());
        }
        let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    if source_version(&file).await? != version {
        return Err("file changed while hashing".into());
    }
    Ok(FileIdentity { file_hash: format!("{:x}", hasher.finalize()), source_version: version.1 })
}

fn emit_progress<R: Runtime>(
    app: &AppHandle<R>,
    event: &str,
    progress: f64,
    file_hash: &str,
    task_id: Option<&str>,
) {
    let mut payload = json!({
        "progress": progress,
        "fileHash": file_hash,
    });
    if let Some(id) = task_id {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("taskId".to_string(), json!(id));
        }
    }
    let _ = app.emit(event, payload);
}

async fn read_chunk_from(
    file: &mut tokio::fs::File,
    start: usize,
    end: usize,
    index: usize,
) -> Result<Vec<u8>, String> {
    file.seek(std::io::SeekFrom::Start(start as u64))
        .await
        .map_err(|e| format!("seek chunk {index} failed: {e}"))?;
    let len = end - start;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf).await.map_err(|e| format!("read chunk {index} failed: {e}"))?;
    Ok(buf)
}

async fn upload_chunks_and_merge<R: Runtime>(
    app: &AppHandle<R>,
    progress_event: &str,
    file_path: &str,
    file_name: &str,
    base_url: &str,
    auth_token: &str,
    lang: &str,
    chunk_url_path: &str,
    merge_url_path: &str,
    chunk_size: usize,
    success_code: i64,
    identity: FileIdentity,
    skip_chunks: &[usize],
    merge_extra: Option<serde_json::Value>,
    task_id: Option<&str>,
    cancel_flag: Option<&Arc<AtomicBool>>,
) -> Result<String, String> {
    let is_cancelled = || cancel_flag.map(|flag| flag.load(Ordering::SeqCst)).unwrap_or(false);

    if is_cancelled() {
        return Err(UPLOAD_CANCELLED.to_string());
    }

    let FileIdentity { file_hash, source_version: version } = identity;
    let (mut file, size) = open_upload_source(file_path, &version).await?;
    let file_size = size as usize;

    emit_progress(app, progress_event, HASH_WEIGHT, &file_hash, task_id);

    let chunk_size = chunk_size.max(1);
    let total_chunks = (file_size + chunk_size - 1) / chunk_size;
    // 复用连接，避免每个分片重建 TLS/TCP
    let client = reqwest::Client::builder()
        .user_agent(DESKTOP_USER_AGENT)
        .pool_max_idle_per_host(4)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let skip_set: std::collections::HashSet<usize> = skip_chunks.iter().copied().collect();
    let chunk_url = format!("{base_url}{chunk_url_path}");

    // 进度事件节流，避免频繁 IPC 打满前端主线程
    let mut last_emit_at = std::time::Instant::now()
        .checked_sub(std::time::Duration::from_secs(1))
        .unwrap_or_else(std::time::Instant::now);
    const PROGRESS_EMIT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);

    for i in 0..total_chunks {
        if is_cancelled() {
            return Err(UPLOAD_CANCELLED.to_string());
        }

        let progress = HASH_WEIGHT + ((i + 1) as f64 / total_chunks as f64) * UPLOAD_WEIGHT;
        let is_last_chunk = i + 1 == total_chunks;

        if skip_set.contains(&i) {
            if is_last_chunk || last_emit_at.elapsed() >= PROGRESS_EMIT_INTERVAL {
                emit_progress(app, progress_event, progress, &file_hash, task_id);
                last_emit_at = std::time::Instant::now();
            }
            continue;
        }

        let start = i * chunk_size;
        let end = (start + chunk_size).min(file_size);
        let chunk_data = read_chunk_from(&mut file, start, end, i).await?;
        if source_version(&file).await?.1 != version {
            return Err("file changed during upload".into());
        }

        if is_cancelled() {
            return Err(UPLOAD_CANCELLED.to_string());
        }

        let part = multipart::Part::bytes(chunk_data)
            .file_name(format!("chunk-{i}"))
            .mime_str("application/octet-stream")
            .map_err(|e| e.to_string())?;

        let form = multipart::Form::new()
            .text("fileHash", file_hash.clone())
            .text("chunkIndex", i.to_string())
            .text("fileName", file_name.to_owned())
            .part("file", part);

        let response = client
            .post(&chunk_url)
            .header("Authorization", auth_token)
            .header("Accept-Language", lang)
            .multipart(form)
            .send()
            .await
            .map_err(|e| format!("chunk {i} request failed: {e}"))?;

        if is_cancelled() {
            return Err(UPLOAD_CANCELLED.to_string());
        }

        if !response.status().is_success() {
            return Err(format!("chunk {} upload failed: HTTP {}", i, response.status()));
        }

        let body: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
        let code = body.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
        if code != success_code {
            let msg = body.get("msg").and_then(|v| v.as_str()).unwrap_or("unknown error");
            return Err(format!("chunk {i} upload error: {msg}"));
        }

        if is_last_chunk || last_emit_at.elapsed() >= PROGRESS_EMIT_INTERVAL {
            emit_progress(app, progress_event, progress, &file_hash, task_id);
            last_emit_at = std::time::Instant::now();
        }

        // 让出执行权，避免长时间占用 runtime 导致界面卡顿
        tokio::task::yield_now().await;
    }

    if is_cancelled() {
        return Err(UPLOAD_CANCELLED.to_string());
    }

    let merge_endpoint = format!("{base_url}{merge_url_path}");
    let mut merge_body = json!({
        "fileHash": file_hash,
        "fileSize": file_size,
        "fileName": file_name,
        "totalChunk": total_chunks,
    });
    if let Some(extra) = merge_extra {
        if let (Some(base), Some(ext)) = (merge_body.as_object_mut(), extra.as_object()) {
            for (k, v) in ext {
                base.insert(k.clone(), v.clone());
            }
        }
    }

    let merge_resp = client
        .post(&merge_endpoint)
        .header("Authorization", auth_token)
        .header("Accept-Language", lang)
        .header("Content-Type", "application/json")
        .json(&merge_body)
        .send()
        .await
        .map_err(|e| format!("merge request failed: {e}"))?;

    if !merge_resp.status().is_success() {
        return Err(format!("merge failed: HTTP {}", merge_resp.status()));
    }

    let merge_body: serde_json::Value = merge_resp.json().await.map_err(|e| e.to_string())?;
    let code = merge_body.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    if code != success_code {
        let msg = merge_body.get("msg").and_then(|v| v.as_str()).unwrap_or("unknown error");
        return Err(format!("merge error: {msg}"));
    }

    let mut file_url =
        merge_body.get("data").and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_default();
    if file_url.is_empty() {
        // 兼容 data 为对象且含 url 字段的返回
        file_url = merge_body
            .get("data")
            .and_then(|v| v.get("url"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_default();
    }
    if file_url.is_empty() {
        return Err("merge error: empty file url".to_string());
    }

    emit_progress(app, progress_event, 100.0, &file_hash, task_id);
    Ok(file_url)
}

/// 消息文件分片上传（保持原命令名 `upload_file_chunks`，与网盘完全隔离）
#[tauri::command]
pub async fn upload_file_chunks<R: Runtime>(
    app: AppHandle<R>,
    param: MessageUploadFileParam,
) -> Result<String, String> {
    let identity = hash_file(&param.file_path, None, None).await?;
    let result = upload_chunks_and_merge(
        &app,
        MESSAGE_PROGRESS_EVENT,
        &param.file_path,
        &param.file_name,
        &param.base_url,
        &param.auth_token,
        &param.lang,
        MESSAGE_CHUNK_URL,
        MESSAGE_MERGE_URL,
        param.chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE),
        0,
        identity,
        &[],
        None,
        None,
        None,
    )
    .await;

    if let Err(err) = &result {
        eprintln!(
            "[upload_file_chunks] failed path={} name={} base={} err={}",
            param.file_path, param.file_name, param.base_url, err
        );
    }

    if param.temp_file.unwrap_or(false) {
        let _ = tokio::fs::remove_file(&param.file_path).await;
    }
    result
}

/// 网盘文件分片上传（独立命令，支持暂停/断点）
#[tauri::command]
pub async fn upload_space_file_chunks<R: Runtime>(
    app: AppHandle<R>,
    param: SpaceUploadFileParam,
) -> Result<String, String> {
    let state = space_upload_task_state();
    let cancel_flag = state.register(&param.task_id);

    let mut skip_chunks = param.skip_chunks.as_deref().unwrap_or(&[]);
    let identity = match (param.file_hash, param.source_version) {
        (Some(file_hash), Some(source_version)) if !file_hash.is_empty() => {
            FileIdentity { file_hash, source_version }
        },
        _ => match hash_file(&param.file_path, None, Some(&cancel_flag)).await {
            Ok(identity) => {
                skip_chunks = &[];
                identity
            },
            Err(error) => {
                state.unregister(&param.task_id);
                return Err(error);
            },
        },
    };

    let merge_extra = json!({ "parentId": param.parent_id });
    let result = upload_chunks_and_merge(
        &app,
        SPACE_PROGRESS_EVENT,
        &param.file_path,
        &param.file_name,
        &param.base_url,
        &param.auth_token,
        &param.lang,
        SPACE_CHUNK_URL,
        SPACE_MERGE_URL,
        param.chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE),
        param.success_code.unwrap_or(0),
        identity,
        skip_chunks,
        Some(merge_extra),
        Some(param.task_id.as_str()),
        Some(&cancel_flag),
    )
    .await;

    state.unregister(&param.task_id);
    result
}

#[tauri::command]
pub async fn compute_space_file_hash(
    param: ComputeSpaceFileHashParam
) -> Result<FileIdentity, String> {
    let state = space_upload_task_state();
    let flag = param.task_id.as_deref().map(|id| state.register(id));
    let result = hash_file(&param.file_path, param.file_size, flag.as_deref()).await;
    if let Some(id) = param.task_id {
        state.unregister(&id);
    }
    result
}

#[tauri::command]
pub fn cancel_space_file_upload(task_id: String) -> Result<bool, String> {
    Ok(space_upload_task_state().request_cancel(&task_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn changes_during_the_remote_check_stop_upload_before_the_first_chunk() {
        let path = std::env::temp_dir().join(format!("linyu-upload-{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, b"old").await.unwrap();
        let name = path.to_str().unwrap();
        let identity = hash_file(name, None, None).await.unwrap();
        tokio::fs::write(&path, b"new").await.unwrap();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000))
            .unwrap();
        drop(file);
        let upload = open_upload_source(name, &identity.source_version).await;
        tokio::fs::remove_file(&path).await.unwrap();
        assert!(upload.is_err());
    }

    #[tokio::test]
    async fn cancelled_or_resized_upload_cannot_reuse_a_stale_file() {
        let path = std::env::temp_dir().join(format!("linyu-upload-{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, b"new").await.unwrap();
        let name = path.to_str().unwrap();
        let flag = AtomicBool::new(true);
        let cancelled = hash_file(name, None, Some(&flag)).await;
        let resized = hash_file(name, Some(2), None).await;
        tokio::fs::remove_file(&path).await.unwrap();
        assert_eq!(cancelled.unwrap_err(), UPLOAD_CANCELLED);
        assert!(resized.is_err());
    }

    #[tokio::test]
    async fn file_identity_uses_the_entire_stream_including_the_last_partial_buffer() {
        let path = std::env::temp_dir().join(format!("linyu-upload-{}", uuid::Uuid::new_v4()));
        let bytes = vec![42u8; 5 * 1024 * 1024 + 17];
        tokio::fs::write(&path, &bytes).await.unwrap();
        let actual = hash_file(path.to_str().unwrap(), None, None).await;
        tokio::fs::remove_file(&path).await.unwrap();
        assert_eq!(actual.unwrap().file_hash, format!("{:x}", Sha256::digest(&bytes)));
    }
}
