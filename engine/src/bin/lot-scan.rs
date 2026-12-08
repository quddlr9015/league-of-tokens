//! Scans this machine's AI tool logs once and prints the day totals as JSON, for comparing engines.
fn main() {
    let started = std::time::Instant::now();
    match lot_engine::scan::scan() {
        Ok(result) => {
            println!("{}", serde_json::to_string(&result).unwrap());
            eprintln!("scanned in {:.1}s, {} files pending", started.elapsed().as_secs_f64(), result.pending_files);
        }
        Err(failure) => {
            eprintln!("scan failed: {failure}");
            std::process::exit(1);
        }
    }
}
