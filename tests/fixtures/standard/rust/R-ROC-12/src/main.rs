#[macro_use] extern crate rocket;
fn dump<P: rocket::Phase>(r: &rocket::Rocket<P>, names: &[(&str, &str)]) {
    for route in r.routes() {
        let n = route.name.as_deref().unwrap_or("?");
        let q = names.iter().find(|(a, _)| *a == n).map(|(_, b)| b.to_string()).unwrap_or(format!("crate::{}", n));
        println!("ROUTE {} {} -> {}", route.method.as_str(), route.uri.path(), q);
        if let Some(query) = route.uri.query() { println!("QUERY {} {} ?{}", route.method.as_str(), route.uri.path(), query); }
    }
}

#[get("/a")] fn a() {}
#[post("/a")] fn b() {}
#[put("/a")] fn c() {}
#[patch("/a")] fn d() {}
#[delete("/a")] fn e() {}
#[head("/a")] fn f() {}
#[options("/a")] fn g() {}
fn main() { dump(&rocket::build().mount("/", routes![a, b, c, d, e, f, g]), &[]); }
