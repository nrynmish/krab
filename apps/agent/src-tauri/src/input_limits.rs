use std::io::{BufReader, Read, Take};

// Keep these in sync with queue.ts and the isolated Python runner.
pub const MAX_TRANSPORT_BYTES: usize = 72_000_000;
const MAX_INPUT_BYTES: usize = 48 * 1024 * 1024;
const MAX_FILES: usize = 200;
pub const TRANSPORT_ERROR: &str =
    "Encoded compilation request exceeds 72 MB. Remove files or compress assets.";
const INPUT_ERROR: &str =
    "Compilation inputs exceed 48 MiB. Remove files or compress assets and compile again.";
const ENCODING_ERROR: &str = "Invalid base64 input. Re-upload the file and compile again.";

// Keep JSON parsing streaming. Reading one byte past the limit distinguishes
// a valid document exactly at the limit from a truncated response.
pub fn read_response<R: Read, T, E>(
    input: R,
    parse: impl FnOnce(&mut BufReader<Take<R>>) -> Result<T, E>,
) -> Result<T, String> {
    let mut reader = BufReader::new(input.take(MAX_TRANSPORT_BYTES as u64 + 1));
    let result = parse(&mut reader);
    if reader.get_ref().limit() == 0 {
        return Err(TRANSPORT_ERROR.into());
    }
    result.map_err(|_| "Invalid coordinator response".into())
}

// The sandbox verifies the decoded lengths again. Do not allocate a second
// copy of every file just to measure the aggregate before launching Docker.
pub fn validate_files<'a>(
    data: impl Iterator<Item = Option<&'a str>>,
) -> Result<(), &'static str> {
    let mut remaining = MAX_INPUT_BYTES;
    for (index, encoded) in data.enumerate() {
        if index >= MAX_FILES {
            return Err("Remove files to compile at most 200 files.");
        }
        let encoded = encoded.ok_or(ENCODING_ERROR)?;
        let body = encoded.trim_end_matches('=');
        let padding = encoded.len() - body.len();
        if encoded.len() % 4 != 0
            || padding > 2
            || !body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
        {
            return Err(ENCODING_ERROR);
        }
        let decoded = encoded.len() / 4 * 3 - padding;
        remaining = remaining.checked_sub(decoded).ok_or(INPUT_ERROR)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn response_limit_detects_a_single_excess_byte_without_buffering_the_body() {
        let read = |size| {
            let input = io::repeat(0).take(size);
            read_response(input, |reader| io::copy(reader, &mut io::sink()))
        };
        let limit = MAX_TRANSPORT_BYTES as u64;
        assert_eq!(read(limit).unwrap(), limit);
        assert_eq!(read(limit + 1).unwrap_err(), TRANSPORT_ERROR);
    }

    #[test]
    fn sums_decoded_bytes_and_accounts_for_each_files_padding() {
        // 64 chunks of 768 KiB less the final 3 bytes, split across two files.
        let chunk = "A".repeat(1024 * 1024);
        let mut files = vec![Some(chunk.as_str()); 63];
        files.extend([Some(&chunk[4..]), Some("YQ=="), Some("YWI=")]);
        assert!(validate_files(files.iter().copied()).is_ok());
        files.push(Some("YQ=="));
        assert_eq!(validate_files(files.into_iter()).unwrap_err(), INPUT_ERROR);
    }

    #[test]
    fn checks_count_and_rejects_malformed_encodings() {
        assert!(validate_files(std::iter::repeat(Some("")).take(200)).is_ok());
        assert!(validate_files(std::iter::repeat(Some("")).take(201)).is_err());
        for invalid in [None, Some("A"), Some("===="), Some("a=bc"), Some("x?==")] {
            assert_eq!(validate_files([invalid].into_iter()).unwrap_err(), ENCODING_ERROR);
        }
    }
}
