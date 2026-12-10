use actix_web::{http::Method, test, App, HttpRequest};

fn mp(req: &HttpRequest, h: &str) -> String {
    format!("{} {}", h, req.match_pattern().unwrap_or_default())
}

// The scope attribute imported by name, the route attributes in four spellings.
use actix_web::scope;

#[scope("/v1")]
mod v1 {
    use actix_web::{get, route, routes, HttpRequest};

    #[get("/a")]
    pub async fn a(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::a") }

    #[actix_web::put("/b")]
    pub async fn b(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::b") }

    #[route("/c", method = "GET", method = "POST")]
    pub async fn c(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::c") }

    #[actix_web::route("/d", method = "DELETE")]
    pub async fn d(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::d") }

    #[routes]
    #[get("/e1")]
    #[get("/e2")]
    pub async fn e(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::e") }
}

#[actix_web::main]
async fn main() {
    let app = test::init_service(
        App::new().service(v1::a).service(v1::b).service(v1::c).service(v1::d).service(v1::e),
    )
    .await;
    let probes = [
        ("GET", "/a"), ("GET", "/v1/a"),
        ("PUT", "/b"), ("PUT", "/v1/b"),
        ("GET", "/c"), ("GET", "/v1/c"), ("POST", "/v1/c"),
        ("DELETE", "/d"), ("DELETE", "/v1/d"),
        ("GET", "/e1"), ("GET", "/v1/e1"), ("GET", "/e2"), ("GET", "/v1/e2"),
    ];
    for (m, uri) in probes {
        let req = test::TestRequest::default().method(Method::from_bytes(m.as_bytes()).unwrap()).uri(uri).to_request();
        let resp = test::call_service(&app, req).await;
        if resp.status().is_success() {
            let body = String::from_utf8_lossy(&test::read_body(resp).await).to_string();
            let (h, p) = body.split_once(' ').unwrap();
            println!("ROUTE {m} {p} -> {h}");
        } else {
            println!("NOROUTE {m} {uri} {}", resp.status().as_u16());
        }
    }
}
