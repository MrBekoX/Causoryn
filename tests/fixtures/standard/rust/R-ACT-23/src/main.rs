use actix_web::{http::Method, test, App, HttpRequest};

fn mp(req: &HttpRequest, h: &str) -> String {
    format!("{} {}", h, req.match_pattern().unwrap_or_default())
}

#[actix_web::scope("/v1")]
mod v1 {
    use actix_web::{get, route, HttpRequest};
    use actix_web::route as ROUTE;
    use actix_web::get as GET;
    use actix_web::route as Route;

    // #[actix_web::routes] (qualified) with bare inner verbs
    #[actix_web::routes]
    #[get("/i1")]
    #[get("/i2")]
    pub async fn i(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::i") }

    // upper-case ROUTE alias (the macro lists "ROUTE")
    #[ROUTE("/h", method = "GET")]
    pub async fn h(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::h") }

    // upper-case GET alias (from_path is lower-case only)
    #[GET("/g")]
    pub async fn g(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::g") }

    // mixed-case Route alias
    #[Route("/r", method = "GET")]
    pub async fn r(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::r") }

    // path-qualified actix_web::head
    #[actix_web::head("/hd")]
    pub async fn hd(req: HttpRequest) -> actix_web::HttpResponse { actix_web::HttpResponse::Ok().insert_header(("x-handler", crate::mp(&req, "crate::v1::hd"))).finish() }

    // bare route with method GET, control
    #[route("/c", method = "GET")]
    pub async fn c(req: HttpRequest) -> String { crate::mp(&req, "crate::v1::c") }
}

#[actix_web::main]
async fn main() {
    let app = test::init_service(
        App::new().service(v1::i).service(v1::h).service(v1::g).service(v1::r).service(v1::hd).service(v1::c),
    )
    .await;
    let probes = [
        ("GET", "/i1"), ("GET", "/v1/i1"), ("GET", "/i2"), ("GET", "/v1/i2"),
        ("GET", "/h"), ("GET", "/v1/h"),
        ("GET", "/g"), ("GET", "/v1/g"),
        ("GET", "/r"), ("GET", "/v1/r"),
        ("HEAD", "/hd"), ("HEAD", "/v1/hd"),
        ("GET", "/c"), ("GET", "/v1/c"),
    ];
    for (m, uri) in probes {
        let req = test::TestRequest::default().method(Method::from_bytes(m.as_bytes()).unwrap()).uri(uri).to_request();
        let resp = test::call_service(&app, req).await;
        if resp.status().is_success() {
            let body = if m == "HEAD" {
                resp.headers().get("x-handler").unwrap().to_str().unwrap().to_string()
            } else {
                String::from_utf8_lossy(&test::read_body(resp).await).to_string()
            };
            let (h, p) = body.split_once(' ').unwrap();
            println!("ROUTE {m} {p} -> {h}");
        } else {
            println!("NOROUTE {m} {uri} {}", resp.status().as_u16());
        }
    }
}
