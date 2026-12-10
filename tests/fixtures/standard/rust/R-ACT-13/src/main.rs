use actix_web::{get, post, put, delete, patch, head, route, routes, web, App, HttpRequest, test, http::Method};
fn mp(req: &HttpRequest, hname: &str) -> String { format!("{} {}", hname, req.match_pattern().unwrap_or_default()) }
macro_rules! probe {
    ($app:expr, $m:expr, $uri:expr) => {{
        let req = test::TestRequest::default().method(Method::from_bytes($m.as_bytes()).unwrap()).uri($uri).to_request();
        let resp = test::call_service(&$app, req).await;
        let st = resp.status();
        let body = test::read_body(resp).await;
        if st.is_success() {
            let b__ = String::from_utf8_lossy(&body).to_string();
            let (hn__, pat__) = b__.split_once(' ').unwrap();
            println!("ROUTE {} {} -> {}", $m, pat__, hn__);
        } else {
            println!("NOROUTE {} {} {}", $m, $uri, st.as_u16());
        }
    }};
}

use actix_web::{connect, options, trace};
#[get("/a")] async fn a(req: HttpRequest) -> String { mp(&req, "crate::a") }
#[post("/a")] async fn b(req: HttpRequest) -> String { mp(&req, "crate::b") }
#[put("/a")] async fn c(req: HttpRequest) -> String { mp(&req, "crate::c") }
#[delete("/a")] async fn d(req: HttpRequest) -> String { mp(&req, "crate::d") }
#[patch("/a")] async fn e(req: HttpRequest) -> String { mp(&req, "crate::e") }
#[head("/a")] async fn f(req: HttpRequest) -> String { mp(&req, "crate::f") }
#[connect("/a")] async fn g(req: HttpRequest) -> String { mp(&req, "crate::g") }
#[options("/a")] async fn h(req: HttpRequest) -> String { mp(&req, "crate::h") }
#[trace("/a")] async fn i(req: HttpRequest) -> String { mp(&req, "crate::i") }
#[actix_web::main]
async fn main() {
    let app = test::init_service(App::new().service(a).service(b).service(c).service(d).service(e).service(f).service(g).service(h).service(i)).await;
    for m in ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "CONNECT", "OPTIONS", "TRACE"] { probe!(app, m, "/a"); }
}
