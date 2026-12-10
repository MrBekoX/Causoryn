use actix_web::{http::Method, test, App, HttpRequest};

fn mp(req: &HttpRequest, h: &str) -> String {
    format!("{} {}", h, req.match_pattern().unwrap_or_default())
}

#[actix_web::scope("/api")]
mod api {
    use actix_web::HttpRequest;

    #[actix_web::get("/users")]
    pub async fn list_users(req: HttpRequest) -> String {
        crate::mp(&req, "crate::api::list_users")
    }

    #[actix_web::post("/users")]
    pub async fn create_user(req: HttpRequest) -> String {
        crate::mp(&req, "crate::api::create_user")
    }
}

#[actix_web::main]
async fn main() {
    let app = test::init_service(
        App::new()
            .service(api::list_users)
            .service(api::create_user),
    )
    .await;
    for (m, uri) in [("GET", "/users"), ("GET", "/api/users"), ("POST", "/users"), ("POST", "/api/users")] {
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
