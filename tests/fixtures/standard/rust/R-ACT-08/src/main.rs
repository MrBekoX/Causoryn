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

async fn h(req: HttpRequest) -> String { mp(&req, "crate::h") }
async fn h2(req: HttpRequest) -> String { mp(&req, "crate::h2") }
#[actix_web::main]
async fn main() {
    let app = test::init_service(App::new()
        .route("/r", web::get().to(h))
        .service(web::resource("/x").route(web::post().to(h2)))).await;
    probe!(app, "GET", "/r");
    probe!(app, "POST", "/x");
}
