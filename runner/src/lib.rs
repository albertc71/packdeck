use std::io::{Read, Write};
use wasmi::{Config, Engine, Linker, Module, Store, StoreLimitsBuilder};

const MODULE: usize = 5 << 20;
const MESSAGE: usize = 256 << 10;
const HEADER: usize = 29;

fn interpret(bytes: &[u8], input: &[u8]) -> Option<Vec<u8>> {
    let mut config = Config::default();
    config
        .consume_fuel(true)
        .allow_start_fn(false)
        .wasm_multi_memory(false)
        .set_max_recursion_depth(128)
        .set_max_stack_height(256 << 10);
    let engine = Engine::new(&config);
    let module = Module::new(&engine, bytes).ok()?;
    if module.imports().next().is_some() {
        return None;
    }
    let limits = StoreLimitsBuilder::new()
        .memory_size(32 << 20)
        .memories(1)
        .tables(1)
        .table_elements(4096)
        .instances(1)
        .trap_on_grow_failure(true)
        .build();
    let mut store = Store::new(&engine, limits);
    store.limiter(|limits| limits);
    store.set_fuel(2_000_000).ok()?;
    let instance = Linker::new(&engine)
        .instantiate_and_start(&mut store, &module)
        .ok()?;
    let memory = instance.get_memory(&store, "memory")?;
    let run = instance
        .get_typed_func::<i32, i64>(&store, "packdeck_v1")
        .ok()?;
    memory.write(&mut store, 0, input).ok()?;
    let result = run.call(&mut store, input.len() as i32).ok()? as u64;
    let length = result as u32 as usize;
    if length == 0 || length > MESSAGE - HEADER {
        return None;
    }
    let mut output = vec![0; length];
    memory
        .read(&store, (result >> 32) as usize, &mut output)
        .ok()?;
    Some(output)
}

fn frame(reader: &mut impl Read, max: usize) -> Option<Vec<u8>> {
    let mut prefix = [0; 4];
    reader.read_exact(&mut prefix).ok()?;
    let len = u32::from_le_bytes(prefix) as usize;
    if len == 0 || len > max {
        return None;
    }
    let mut bytes = vec![0; len];
    reader.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

pub fn serve(mut reader: impl Read, mut writer: impl Write) -> Option<()> {
    writer.write_all(b"PDL1").ok()?;
    writer.flush().ok()?;
    let module = frame(&mut reader, MODULE)?;
    let request = frame(&mut reader, MESSAGE)?;
    if reader.read(&mut [0]).ok()? != 0
        || request.len() <= HEADER
        || &request[..4] != b"PDW1"
        || !(1..=4).contains(&request[4])
        || request[21..HEADER] == [0; 8]
    {
        return None;
    }
    // The guest cannot choose the correlation header or see another invocation's identifiers.
    let output = interpret(&module, &request[HEADER..])?;
    writer
        .write_all(&((HEADER + output.len()) as u32).to_le_bytes())
        .ok()?;
    writer.write_all(&request[..HEADER]).ok()?;
    writer.write_all(&output).ok()?;
    writer.flush().ok()
}

#[cfg(target_os = "windows")]
#[unsafe(no_mangle)]
pub extern "C" fn packdeck_stdio() -> i32 {
    if serve(std::io::stdin().lock(), std::io::stdout().lock()).is_some() {
        0
    } else {
        72
    }
}

/// # Safety
/// The service owns the immutable XPC request for the duration of the call and
/// supplies a separate writable buffer of MESSAGE + 8 bytes.
#[cfg(target_os = "macos")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn packdeck_request(data: *const u8, len: usize, output: *mut u8) -> usize {
    if len == 0 || len > MODULE + MESSAGE + 8 {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    let mut result = Vec::new();
    if serve(bytes, &mut result).is_none() {
        return 0;
    }
    // XPC acknowledges confinement before accepting the frame, not in its reply.
    let reply = &result[4..];
    unsafe {
        std::ptr::copy_nonoverlapping(reply.as_ptr(), output, reply.len());
    }
    reply.len()
}
