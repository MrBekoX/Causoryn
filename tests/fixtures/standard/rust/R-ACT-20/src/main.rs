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

#[get("/p")]
async fn p(req: HttpRequest) -> String { mp(&req, "crate::p") }
fn api(cfg: &mut web::ServiceConfig) { cfg.service(p); }
#[actix_web::main]
async fn main() {
    let app = test::init_service(App::new()
        .service(web::scope("/v1").configure(api))
        .service(web::scope("/v2").configure(api))).await;
    probe!(app, "GET", "/p");
    probe!(app, "GET", "/v1/p");
    probe!(app, "GET", "/v2/p");
}
