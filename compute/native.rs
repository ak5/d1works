use std::{hint::black_box, io::{self, Read}, time::Instant};

include!("../gateway/rust/src/kernels.rs");

fn bench<T: std::fmt::Debug>(name: &str, repetitions: usize, f: impl Fn() -> T) {
    let expected = f();
    let mut times = Vec::new();
    for _ in 0..repetitions {
        let start = Instant::now();
        let value = black_box(f());
        times.push(start.elapsed().as_nanos());
        drop(value);
    }
    println!(r#"{{"name":"{}","ns":{:?},"rows":{:?}}}"#, name, times, expected);
}

fn main() {
    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw).unwrap();
    let mut data = raw.split_whitespace().map(|v| v.parse::<usize>().unwrap());
    let repetitions = data.next().unwrap();
    let writes: Vec<_> = (0..data.next().unwrap()).map(|_| [data.next().unwrap(), data.next().unwrap()]).collect();
    let values: Vec<_> = data.collect();
    bench("reconcile", repetitions, || reconcile(black_box(&writes)));
    bench("downsample", repetitions, || downsample(black_box(&values)));
    bench("percentiles", repetitions, || percentiles(black_box(&values)));
    bench("compress", repetitions, || compress(black_box(&values)));
}
