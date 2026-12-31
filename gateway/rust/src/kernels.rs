pub fn reconcile(writes: &[[usize; 2]]) -> Vec<[usize; 3]> {
    let mut edges: Vec<_> = writes.iter().flatten().copied().collect();
    edges.sort_unstable();
    edges.dedup();
    let mut out: Vec<[usize; 3]> = Vec::new();
    for pair in edges.windows(2) {
        let (start, end) = (pair[0], pair[1]);
        if let Some(id) = writes.iter().rposition(|&[a, b]| a <= start && start < b) {
            if let Some(prev) = out.last_mut().filter(|p| p[1] == start && p[2] == id) {
                prev[1] = end;
                continue;
            }
            out.push([start, end, id]);
        }
    }
    out
}

pub fn downsample(values: &[usize]) -> Vec<[usize; 2]> {
    values
        .chunks(64)
        .map(|chunk| [*chunk.iter().min().unwrap(), *chunk.iter().max().unwrap()])
        .collect()
}

pub fn percentiles(values: &[usize]) -> Vec<[usize; 2]> {
    let mut bins = [0usize; 64];
    for &v in values {
        bins[v / 16] += 1;
    }
    [50, 95, 99]
        .map(|p| {
            let mut count = 0;
            let bin = bins
                .iter()
                .position(|n| {
                    count += n;
                    count * 100 >= p * values.len()
                })
                .unwrap();
            [p, bin * 16 + 15]
        })
        .to_vec()
}

pub fn compress(values: &[usize]) -> Vec<[usize; 2]> {
    let mut out: Vec<[usize; 2]> = Vec::new();
    for &v in values {
        if let Some(run) = out.last_mut().filter(|run| run[0] == v) {
            run[1] += 1;
            continue;
        }
        out.push([v, 1]);
    }
    out
}
