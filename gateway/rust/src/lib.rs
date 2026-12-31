#[cfg(feature = "bench")]
mod kernels;
mod protocol;
mod routing;
mod sql;

use worker::*;

#[cfg(feature = "bench")]
#[derive(serde::Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Probe {
    Compute {
        compute: String,
        #[serde(default)]
        writes: Vec<[usize; 2]>,
        #[serde(default)]
        values: Vec<usize>,
    },
    Echo {
        echo: String,
    },
    Read {
        key: String,
    },
    Query {
        statements: Vec<sql::Statement>,
    },
}

// Only expose this Worker to trusted callers through a private service binding.
#[event(fetch)]
async fn fetch(req: Request, env: Env, ctx: Context) -> Result<Response> {
    if req.path() == "/d1" {
        return protocol::handle(req, &env, &ctx).await;
    }
    #[cfg(feature = "bench")]
    if env.var("D1WORKS_BENCH").is_ok_and(|v| v.to_string() == "1") {
        return benchmark(req, env).await;
    }
    Response::error("Not found", 404)
}

#[cfg(feature = "bench")]
async fn benchmark(mut req: Request, env: Env) -> Result<Response> {
    if req.method() != Method::Post {
        return Response::error("Expected POST", 405);
    }
    if req.headers().get("content-type")?.as_deref() == Some("application/octet-stream") {
        let bytes = req.bytes().await?;
        if req.path() == "/downsample" {
            let (pairs, tail) = bytes.as_chunks::<2>();
            if !tail.is_empty() || bytes.len() > 131072 {
                return Response::error("Invalid samples", 400);
            }
            let values: Vec<_> = pairs
                .iter()
                .map(|&p| u16::from_le_bytes(p) as usize)
                .collect();
            return Response::from_json(&kernels::downsample(&values));
        }
        return Response::from_bytes(bytes);
    }
    match req.json::<Probe>().await {
        Ok(Probe::Compute {
            compute,
            writes,
            values,
        }) => {
            if writes.len() > 512 || values.len() > 65536 || values.iter().any(|v| *v >= 1024) {
                return Response::error("Invalid input", 400);
            }
            match compute.as_str() {
                "reconcile" => Response::from_json(&kernels::reconcile(&writes)),
                "percentiles" => Response::from_json(&kernels::percentiles(&values)),
                "downsample" => Response::from_json(&kernels::downsample(&values)),
                "compress" => Response::from_json(&kernels::compress(&values)),
                _ => Response::error("Invalid operation", 400),
            }
        }
        Ok(Probe::Echo { echo }) => Response::from_json(&serde_json::json!({ "echo": echo })),
        Ok(Probe::Read { key }) => {
            let value = env.kv("KV")?.get(&key).text().await?;
            json(value.unwrap_or_else(|| "null".into()))
        }
        Ok(Probe::Query { statements }) if !statements.is_empty() => {
            json(sql::execute(env.d1("DB")?, statements).await?)
        }
        _ => Response::error("Invalid benchmark request", 400),
    }
}

fn json(body: String) -> Result<Response> {
    let mut response = Response::ok(body)?;
    response
        .headers_mut()
        .set("Content-Type", "application/json")?;
    Ok(response)
}
