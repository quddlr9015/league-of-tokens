//! How much of this computer the AI tools use right now: processor and memory, per tool, with the programs each tool
//! started (MCP servers, shells, builds) counted as its own. Read only while the panel asks, shown on this computer only.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

/// The last look at the system: processor use is what was spent since the one before.
static SYSTEM: LazyLock<Mutex<System>> = LazyLock::new(|| Mutex::new(System::new()));

/// One running program, as far as telling tools apart needs.
struct Program {
    parent: Option<u32>,
    /// The tool it is, by its own file; None for everything else.
    tool: Option<&'static str>,
    /// Percent of the whole computer's processors.
    cpu: f64,
    memory: u64,
}

/// The tool a program is, from its file and what it was started with, or None. A script's interpreter (node, bun,
/// python) is the tool the script belongs to.
fn tool_of(file: &str, arguments: &[String]) -> Option<&'static str> {
    let file = file.replace('\\', "/").to_lowercase();
    // App bundles and Windows folders first: an app's helpers carry names of their own.
    const FOLDERS: [(&str, &str); 11] = [
        ("/claude/claude-code/", "Claude Code"),
        ("/claude/versions/", "Claude Code"),
        ("/claude.app/", "Claude"),
        ("/anthropicclaude/", "Claude"),
        ("/codex.app/", "Codex"),
        ("/cursor.app/", "Cursor"),
        ("/programs/cursor/", "Cursor"),
        ("/antigravity.app/", "Antigravity"),
        ("/windsurf.app/", "Windsurf"),
        ("/lm studio.app/", "LM Studio"),
        ("/ollama.app/", "Ollama"),
    ];
    if let Some((_, tool)) = FOLDERS.iter().find(|(folder, _)| file.contains(folder)) {
        return Some(tool);
    }
    let base = |path: &str| path.rsplit(['/', '\\']).next().unwrap_or_default().to_lowercase().trim_end_matches(".exe").to_string();
    let named = |name: &str| match name {
        "claude" => Some("Claude Code"),
        "codex" => Some("Codex"),
        "cursor" | "cursor-agent" => Some("Cursor"),
        "gemini" => Some("Gemini CLI"),
        "qwen" => Some("Qwen Code"),
        "opencode" => Some("OpenCode"),
        "agy" | "antigravity" => Some("Antigravity"),
        "windsurf" => Some("Windsurf"),
        "ollama" => Some("Ollama"),
        _ => None,
    };
    let program = base(&file);
    if let Some(tool) = named(&program) {
        return Some(tool);
    }
    if !["node", "bun", "deno"].contains(&program.as_str()) && !program.starts_with("python") {
        return None;
    }
    let script = arguments.iter().skip(1).find(|argument| !argument.starts_with('-'))?.replace('\\', "/").to_lowercase();
    const PACKAGES: [(&str, &str); 5] = [
        ("@anthropic-ai/claude-code/", "Claude Code"),
        ("@openai/codex/", "Codex"),
        ("@google/gemini-cli/", "Gemini CLI"),
        ("@qwen-code/qwen-code/", "Qwen Code"),
        ("/opencode-ai/", "OpenCode"),
    ];
    PACKAGES.iter().find(|(package, _)| script.contains(package)).map(|(_, tool)| *tool).or_else(|| script.contains('/').then(|| named(&base(&script))).flatten())
}

/// Each tool's running copies, processor and memory, the most memory first. A program belongs to the nearest tool that
/// started it, itself included; a tool's copy started by another copy of it (a helper, a wrapper) is not a second one.
fn per_tool(programs: &HashMap<u32, Program>) -> Vec<(&'static str, usize, f64, u64)> {
    let nearest = |start: Option<u32>| {
        let mut at = start;
        // A parent chain is short; the limit ends one that loops, as a reused process number can make it.
        for _ in 0..64 {
            let program = programs.get(&at?)?;
            if program.tool.is_some() {
                return program.tool;
            }
            at = program.parent;
        }
        None
    };
    let mut tools: HashMap<&'static str, (usize, f64, u64)> = HashMap::new();
    for program in programs.values() {
        let above = nearest(program.parent);
        let Some(tool) = program.tool.or(above) else { continue };
        let used = tools.entry(tool).or_default();
        used.0 += usize::from(program.tool.is_some() && above != program.tool);
        used.1 += program.cpu;
        used.2 += program.memory;
    }
    let mut list: Vec<_> = tools.into_iter().map(|(tool, (copies, cpu, memory))| (tool, copies, cpu, memory)).collect();
    list.sort_by(|a, b| b.3.cmp(&a.3).then(a.0.cmp(b.0)));
    list
}

/// Memory as Activity Monitor counts it, which leaves out what programs share; None for another user's program.
#[cfg(target_os = "macos")]
fn footprint(pid: u32) -> Option<u64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
    // SAFETY: the buffer is a rusage_info_v2, the flavor asked for, and is read only when the call says it filled it.
    let filled = unsafe { libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) } == 0;
    filled.then(|| unsafe { usage.assume_init() }.ri_phys_footprint)
}

#[cfg(not(target_os = "macos"))]
fn footprint(_: u32) -> Option<u64> {
    None
}

/// { cpu, memory, memoryTotal, tools: [{ name, copies, cpu, memory }] }: percents of the whole computer and bytes. The
/// first look has nothing to compare with, so its processor use is null.
pub fn now() -> Value {
    let mut system = SYSTEM.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let first = system.processes().is_empty();
    system.refresh_memory();
    system.refresh_cpu_usage();
    let details = ProcessRefreshKind::nothing().with_cpu().with_memory().with_exe(UpdateKind::OnlyIfNotSet).with_cmd(UpdateKind::OnlyIfNotSet).without_tasks();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, details);
    let cores = system.cpus().len().max(1) as f64;
    let programs = system
        .processes()
        .iter()
        .map(|(pid, process)| {
            let arguments: Vec<String> = process.cmd().iter().map(|argument| argument.to_string_lossy().into_owned()).collect();
            let file = process.exe().map(|file| file.to_string_lossy().into_owned()).filter(|file| !file.is_empty());
            let file = file.or_else(|| arguments.first().cloned()).unwrap_or_else(|| process.name().to_string_lossy().into_owned());
            let program = Program {
                parent: process.parent().map(|parent| parent.as_u32()),
                tool: tool_of(&file, &arguments),
                cpu: f64::from(process.cpu_usage()) / cores,
                memory: process.memory(),
            };
            (pid.as_u32(), program)
        })
        .collect::<HashMap<_, _>>();
    let mut programs = programs;
    if cfg!(target_os = "macos") {
        for (pid, program) in programs.iter_mut() {
            program.memory = footprint(*pid).unwrap_or(program.memory);
        }
    }
    let cpu = |percent: f64| if first { Value::Null } else { json!(percent.clamp(0.0, 100.0)) };
    let tools: Vec<Value> = per_tool(&programs).into_iter().map(|(name, copies, used, memory)| json!({ "name": name, "copies": copies, "cpu": cpu(used), "memory": memory })).collect();
    json!({ "cpu": cpu(f64::from(system.global_cpu_usage())), "memory": system.used_memory(), "memoryTotal": system.total_memory(), "tools": tools })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(file: &str, arguments: &[&str]) -> Option<&'static str> {
        tool_of(file, &arguments.iter().map(|argument| argument.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn tells_the_tools_apart() {
        assert_eq!(tool("/Users/me/.local/share/claude/versions/2.1.346", &["claude"]), Some("Claude Code"));
        assert_eq!(tool("/Users/me/Library/Application Support/Claude/claude-code/2.1.3/claude.app/Contents/MacOS/claude", &[]), Some("Claude Code"));
        assert_eq!(tool("/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper", &[]), Some("Claude"));
        assert_eq!(tool(r"C:\Users\me\.local\bin\claude.exe", &[]), Some("Claude Code"));
        assert_eq!(tool(r"C:\Users\me\AppData\Local\AnthropicClaude\app-1.0\claude.exe", &[]), Some("Claude"));
        assert_eq!(tool("/opt/homebrew/bin/node", &["node", "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"]), Some("Codex"));
        assert_eq!(tool("/opt/homebrew/bin/node", &["node", "--no-warnings", "/opt/homebrew/bin/gemini"]), Some("Gemini CLI"));
        // A file or project that only mentions a tool is not it.
        assert_eq!(tool("/opt/homebrew/bin/node", &["node", "/Users/me/claude/server.js"]), None);
        assert_eq!(tool("/usr/bin/vim", &["vim", "/Users/me/.claude/CLAUDE.md"]), None);
        assert_eq!(tool("/System/Library/CursorUIViewService.xpc/Contents/MacOS/CursorUIViewService", &[]), None);
    }

    #[test]
    fn what_a_tool_started_counts_as_its_own() {
        let program = |parent, tool, cpu, memory| Program { parent, tool, cpu, memory };
        let programs = HashMap::from([
            (1, program(None, None, 50.0, 900)),
            (10, program(Some(1), Some("Claude Code"), 1.0, 100)),
            (11, program(Some(10), None, 2.0, 10)),                  // its shell
            (12, program(Some(11), None, 3.0, 20)),                  // a build in that shell
            (13, program(Some(11), Some("Codex"), 4.0, 40)),         // Codex, started by Claude Code
            (14, program(Some(13), Some("Codex"), 1.0, 5)),          // its own helper
            (20, program(Some(1), Some("Claude Code"), 0.0, 100)),
            (30, program(Some(31), None, 9.0, 9)),                   // two that name each other as parent
            (31, program(Some(30), None, 9.0, 9)),
        ]);
        assert_eq!(per_tool(&programs), [("Claude Code", 2, 6.0, 230), ("Codex", 1, 5.0, 45)]);
    }

    #[test]
    fn reads_this_computer() {
        assert!(now()["cpu"].is_null());
        std::thread::sleep(std::time::Duration::from_millis(400));
        let started = std::time::Instant::now();
        let read = now();
        println!("{} in {:?}", serde_json::to_string_pretty(&read).unwrap(), started.elapsed());
        assert!(read["cpu"].is_number());
        assert!(read["memory"].as_u64().unwrap() > 0 && read["memory"].as_u64() <= read["memoryTotal"].as_u64());
    }
}
