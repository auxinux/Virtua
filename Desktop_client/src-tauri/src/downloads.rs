//! Downloads that survive an interruption (a Windows ISO is 8 GB).
//!
//! The bytes go to `<file>.download`; a small file next to it says which
//! version they belong to. Without it, a file replaced on the server between
//! two tries gave a mix of both, and a download interrupted at the very last
//! step failed for ever: asked for nothing more, the server answers 416.
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use reqwest::header::{CONTENT_RANGE, ETAG, IF_RANGE, LAST_MODIFIED, RANGE};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
struct Part {
    /// Address without its query: signed links change at every request.
    source: String,
    /// Strong ETag, or the date: what the server compares.
    validator: String,
    total: Option<u64>,
}

fn part_file(partial: &Path) -> PathBuf {
    let name = partial.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    partial.with_file_name(format!("{name}.json"))
}

fn source_of(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or_default().to_string()
}

fn header(response: &reqwest::blocking::Response, name: reqwest::header::HeaderName) -> Option<String> {
    response.headers().get(name)?.to_str().ok().map(str::to_string)
}

/// Download `url` into `partial`, going on where an earlier try stopped when
/// the server still has the same file. Returns the size.
pub fn fetch(client: &reqwest::blocking::Client, url: &str, partial: &Path, mut progress: impl FnMut(u64, Option<u64>)) -> Result<u64, String> {
    let note = part_file(partial);
    let known: Option<Part> = fs::read_to_string(&note).ok().and_then(|raw| serde_json::from_str(&raw).ok()).filter(|part: &Part| part.source == source_of(url));
    let mut already = fs::metadata(partial).map(|m| m.len()).unwrap_or(0);
    if known.is_none() || known.as_ref().is_some_and(|part| part.total.is_some_and(|total| already > total)) {
        already = 0;
    }

    let mut request = client.get(url);
    if let Some(part) = known.as_ref().filter(|_| already > 0) {
        // From the last byte, not after it: a complete file then answers 206.
        request = request.header(RANGE, format!("bytes={}-", already - 1)).header(IF_RANGE, &part.validator);
    }
    let mut response = request.send().map_err(|err| format!("Telechargement impossible: {err}"))?;
    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        already = 0;
        response = client.get(url).send().map_err(|err| format!("Telechargement impossible: {err}"))?;
    }
    if !response.status().is_success() {
        return Err(format!("Telechargement impossible: HTTP {}", response.status()));
    }

    let resumed = already > 0
        && response.status() == StatusCode::PARTIAL_CONTENT
        && header(&response, CONTENT_RANGE).is_some_and(|range| range.starts_with(&format!("bytes {}-", already - 1)));
    if response.status() == StatusCode::PARTIAL_CONTENT && !resumed {
        return Err("Telechargement impossible: reponse partielle inattendue".into());
    }
    let mut received = if resumed { already - 1 } else { 0 };
    let total = response.content_length().map(|rest| rest + received);

    let mut file = if resumed {
        let file = fs::OpenOptions::new().write(true).open(partial).and_then(|file| file.set_len(received).map(|_| file));
        file.and_then(|mut file| std::io::Seek::seek(&mut file, std::io::SeekFrom::End(0)).map(|_| file))
    } else {
        let _ = fs::remove_file(&note);
        fs::File::create(partial)
    }
    .map_err(|err| err.to_string())?;
    if !resumed {
        let validator = header(&response, ETAG).filter(|tag| !tag.starts_with("W/")).or_else(|| header(&response, LAST_MODIFIED));
        if let Some(validator) = validator {
            let part = Part { source: source_of(url), validator, total };
            let _ = serde_json::to_string(&part).map(|raw| fs::write(&note, raw));
        }
    }

    let mut buffer = vec![0_u8; 128 * 1024];
    let mut told = 0;
    loop {
        let size = response.read(&mut buffer).map_err(|err| format!("Lecture telechargement impossible: {err}"))?;
        if size == 0 {
            break;
        }
        file.write_all(&buffer[..size]).map_err(|err| err.to_string())?;
        received += size as u64;
        if received - told >= 512 * 1024 || total == Some(received) {
            told = received;
            progress(received, total);
        }
    }
    file.sync_all().map_err(|err| err.to_string())?;
    if total.is_some_and(|total| total != received) {
        return Err("Telechargement interrompu avant la fin: relancez-le, il reprendra ou il en est.".into());
    }
    let _ = fs::remove_file(&note);
    Ok(received)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::sync::{Arc, Mutex};

    /// A file server with ranges; returns its address and the requests seen.
    fn serve(content: Arc<Mutex<(Vec<u8>, String)>>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/file.iso", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(vec![]));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut range = None;
                let mut if_range = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.trim().to_lowercase();
                    if let Some(value) = lower.strip_prefix("range: bytes=") {
                        range = value.trim_end_matches('-').parse::<usize>().ok();
                    }
                    if let Some(value) = lower.strip_prefix("if-range: ") {
                        if_range = value.to_string();
                    }
                }
                let (bytes, tag) = content.lock().unwrap().clone();
                log.lock().unwrap().push(format!("{range:?}"));
                let mut stream = stream;
                let head = |status: &str, length: usize, extra: String| format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nETag: {tag}\r\nConnection: close\r\n{extra}\r\n");
                let _ = match range.filter(|_| if_range == tag) {
                    Some(from) if from < bytes.len() => {
                        let extra = format!("Content-Range: bytes {from}-{}/{}\r\n", bytes.len() - 1, bytes.len());
                        stream.write_all(head("206 Partial Content", bytes.len() - from, extra).as_bytes()).and_then(|_| stream.write_all(&bytes[from..]))
                    }
                    _ => stream.write_all(head("200 OK", bytes.len(), String::new()).as_bytes()).and_then(|_| stream.write_all(&bytes)),
                };
            }
        });
        (url, seen)
    }

    #[test]
    fn an_interrupted_download_goes_on_and_never_mixes_two_versions() {
        let dir = std::env::temp_dir().join(format!("virtua-download-{}", crate::random_token()));
        fs::create_dir_all(&dir).unwrap();
        let partial = dir.join("file.iso.download");
        let first: Vec<u8> = (0..300_000_u32).map(|i| (i % 251) as u8).collect();
        let content = Arc::new(Mutex::new((first.clone(), "\"v1\"".to_string())));
        let (url, seen) = serve(content.clone());
        let client = reqwest::blocking::Client::new();
        let stop_at = |size: usize| {
            fs::write(&partial, &first[..size]).unwrap();
            fs::write(part_file(&partial), serde_json::to_string(&Part { source: url.clone(), validator: "\"v1\"".into(), total: Some(first.len() as u64) }).unwrap()).unwrap();
        };

        // Stopped halfway: only the rest is asked, signed link or not.
        stop_at(100_000);
        assert_eq!(fetch(&client, &format!("{url}?sig=2"), &partial, |_, _| {}).unwrap(), 300_000);
        assert_eq!(fs::read(&partial).unwrap(), first);
        assert_eq!(seen.lock().unwrap().last().unwrap(), "Some(99999)");
        assert!(!part_file(&partial).exists());

        // Stopped once everything was there, just before the rename.
        stop_at(first.len());
        assert_eq!(fetch(&client, &url, &partial, |_, _| {}).unwrap(), 300_000);
        assert_eq!(fs::read(&partial).unwrap(), first);

        // The server has another file by now.
        stop_at(100_000);
        let second = vec![7_u8; 200_000];
        *content.lock().unwrap() = (second.clone(), "\"v2\"".into());
        assert_eq!(fetch(&client, &url, &partial, |_, _| {}).unwrap(), 200_000);
        assert_eq!(fs::read(&partial).unwrap(), second);

        // A partial file of an unknown version (0.7) starts over.
        fs::write(&partial, vec![1_u8; 50]).unwrap();
        assert_eq!(fetch(&client, &url, &partial, |_, _| {}).unwrap(), 200_000);
        assert_eq!(fs::read(&partial).unwrap(), second);
        let _ = fs::remove_dir_all(&dir);
    }
}
