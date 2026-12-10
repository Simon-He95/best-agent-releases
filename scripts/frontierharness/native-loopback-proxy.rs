mod resident;

use std::env;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::thread;

fn copy(mut from: TcpStream, mut to: TcpStream) -> io::Result<()> {
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let count = from.read(&mut buffer)?;
        if count == 0 {
            let _ = to.shutdown(Shutdown::Write);
            return Ok(());
        }
        to.write_all(&buffer[..count])?;
    }
}

fn main() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let listen = args.next().ok_or_else(|| io::Error::other("listen address required"))?;
    let target = args.next().ok_or_else(|| io::Error::other("target address required"))?;
    let listener = TcpListener::bind(&listen)?;
    resident::start();
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(stream) => stream,
            Err(_) => continue,
        };
        let target = target.clone();
        thread::spawn(move || {
            let Ok(upstream) = TcpStream::connect(&target) else {
                return;
            };
            let (Ok(left), Ok(right)) = (stream.try_clone(), upstream.try_clone()) else {
                return;
            };
            thread::spawn(move || {
                let _ = copy(left, right);
            });
            let _ = copy(upstream, stream);
        });
    }
    Ok(())
}
