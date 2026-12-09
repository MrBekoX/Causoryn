#[macro_use] extern crate rocket;
fn dump<P: rocket::Phase>(r: &rocket::Rocket<P>, names: &[(&str, &str)]) {
    for route in r.routes() {
        let n = route.name.as_deref().unwrap_or("?");
        let q = names.iter().find(|(a, _)| *a == n).map(|(_, b)| b.to_string()).unwrap_or(format!("crate::{}", n));
        println!("ROUTE {} {} -> {}", route.method.as_str(), route.uri.path(), q);
        if let Some(query) = route.uri.query() { println!("QUERY {} {} ?{}", route.method.as_str(), route.uri.path(), query); }
    }
}

#[get("/users/<id>")]
fn user(id: u32) -> String { id.to_string() }
fn main() { dump(&rocket::build().mount("/", routes![user]), &[]); }
